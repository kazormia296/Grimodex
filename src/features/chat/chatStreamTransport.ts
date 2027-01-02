import {
  attemptAiAuditPersistenceFailureTerminal,
  beginAiAuditExecution,
  cancelAiAuditExecution,
  completeAiAuditExecution,
  failAiAuditExecution,
  markAiAuditDispatched,
  recordAiAuditPartials,
  type AiAuditPartialInput,
} from "@/features/ai-audit/api";
import {
  checkedSend,
  notDispatched,
  type SendAttempt,
} from "@/features/ai-context/checkedSend";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import {
  replaceChatSystem,
  type ChatSystem,
  type ChatSendContext,
} from "./chatSendContext";
import { createOrderedStreamAuditBatchQueue } from "@/features/ai-audit/orderedStreamAudit";
import {
  auditErrorSnapshot,
  auditRequestFromChatArgs,
  beforeIpcDispatchDetails,
  nativeAiAuditContext,
  type AiAuditTransportContext,
  profileActivationStopAuditMetadata,
} from "@/features/ai-audit/transportContext";
import type { AiAuditExecutionHandle } from "@/features/ai-audit/types";
import type { AgentLLMResponse } from "./agent/agentTypes";
import { debugLog } from "@/lib/debugLog";
import { invoke, listen } from "@/lib/tauri";
import { AGENT_TOOL_STOP_CODE } from "@/../electron/shared/agentToolFailure";
import { AI_REQUEST_STOPPED_BY_USER } from "@/../electron/shared/aiRequestStop";
import type { ThinkingParams } from "./agent/modelLimits";
import {
  chatAuditRouteCoverage,
  resolveChatAuditRoute,
} from "./singleShotTransport";

import {
  createTransportExecution,
  type CancellationDelivery,
  type StreamCallbacks,
  type TransportExecutionHandle,
} from "./transportExecutionHandle";

interface StreamChunkPayload {
  streamId: string;
  delta: string;
  block_type: "text" | "thinking";
}

interface StreamDonePayload {
  streamId: string;
  stop_reason: string;
  input_tokens?: number;
  output_tokens?: number;
  /** N4: OpenRouter streaming の usage.cost (USD)。他プロバイダは null/欠落。 */
  cost?: number;
  /** N4: prompt cache 読込トークン (cache hit)。欠落=キャッシュ未使用/未到達。 */
  cache_read_tokens?: number;
  /** N4: prompt cache 書込トークン (cache write、コスト側)。 */
  cache_write_tokens?: number;
}

interface StreamErrorPayload {
  streamId: string;
  message: string;
}

interface StreamAbortReceipt {
  abortCommandAcknowledged: boolean;
  transportTerminationObserved: boolean;
}

export type { StreamCallbacks } from "./transportExecutionHandle";

/**
 * Send a chat message with streaming response.
 * The execution owns audit observation independently of projection delivery.
 */
async function openChatMessageStream(
  messages: { role: string; content: string }[],
  thinkingParams: ThinkingParams | undefined,
  callbacks: StreamCallbacks,
  { sendSources, onSendAccepted, ...auditContext }: ChatSendContext,
  systemCacheSegments?: string[],
  apiVariant?: string | null,
  systemVolatileTail?: string,
  model?: string | null,
  /**
   * Chat の別プロバイダ一時送信: プロバイダ override（null/未指定 = 設定の既定プロバイダ）。
   * 値は `AiProvider` 文字列。送信モデル(model)と同じプロバイダの名前空間に属していること。
   */
  provider?: string | null,
  /**
   * OpenAI 互換: このストリームだけ別エンドポイントへ向ける override。
   * null/未指定なら設定の active エンドポイント。provider!=互換 では無視される。
   */
  endpointId?: string | null,
  /** Finalized output limit shared with the context reservation. */
  requestMaxOutputTokens?: number | null,
  /** Immutable route snapshot; takes precedence over the legacy override. */
  resolvedProvider?: string | null,
  resolvedEndpointId?: string | null,
  /** Ollama endpoint authority snapshot; backend compares but never trusts it as a URL. */
  expectedOllamaEndpoint?: string | null,
) {
  const args: Record<string, unknown> = {
    messages,
    thinking: thinkingParams?.thinking ?? null,
    effort: thinkingParams?.effort ?? null,
    reasoningEnabled: thinkingParams?.reasoningEnabled ?? null,
    reasoningEffort: thinkingParams?.reasoningEffort ?? null,
    systemCacheSegments: systemCacheSegments ?? null,
    apiVariant: apiVariant ?? null,
    systemVolatileTail: systemVolatileTail ?? null,
    model: model ?? null,
    provider: resolvedProvider ?? provider ?? null,
    endpointId: resolvedEndpointId ?? endpointId ?? null,
    expectedOllamaEndpoint: expectedOllamaEndpoint ?? null,
    ...(requestMaxOutputTokens != null ? { requestMaxOutputTokens } : {}),
  };
  return checkedSend(sendSources, auditContext, (context, attempt) =>
    startAuditedChatStream(
      replaceChatSystem(args, messages, attempt?.replacement),
      callbacks,
      context,
      attempt,
      onSendAccepted,
    ),
  );
}

function allowCheckedSend(
  attempt: SendAttempt<ChatSystem>,
  executionId: string,
  onSendAccepted: ChatSendContext["onSendAccepted"],
): boolean {
  if (!attempt.allow()) return false;
  try {
    onSendAccepted?.(attempt.replacement, executionId);
    return true;
  } catch (error) {
    // 停止・切替も guard の拒否として未送信の監査を閉じる。
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === AGENT_TOOL_STOP_CODE
    )
      return false;
    throw error;
  }
}

async function startAuditedChatStream(
  args: Record<string, unknown>,
  callbacks: StreamCallbacks,
  auditContext: AiAuditTransportContext,
  attempt?: SendAttempt<ChatSystem>,
  onSendAccepted?: ChatSendContext["onSendAccepted"],
) {
  const route = resolveChatAuditRoute(args);
  const routeCoverage = chatAuditRouteCoverage(route);
  const audit = await beginAiAuditExecution({
    ...auditContext,
    request: auditRequestFromChatArgs(args, route),
    ...routeCoverage,
    limitations: [
      ...(routeCoverage.limitations ?? []),
      "audit-storage-failure-may-prevent-recovery-terminal",
    ],
  });
  const streamId = audit.executionId;
  args.streamId = streamId;
  args.auditContext = nativeAiAuditContext(audit);
  let text = "";
  let thinking = "";
  let transportTerminal = false;
  let cancellation: CancellationDelivery | undefined;
  let abortCommand: Promise<StreamAbortReceipt> | null = null;
  let streamSequence = 0;
  const unlisteners: Array<() => void> = [];
  const releaseListeners = (): void => {
    unlisteners.splice(0).forEach((unlisten) => unlisten());
  };
  const requestAbort = (): Promise<StreamAbortReceipt> => {
    abortCommand ??= abortChatStream(streamId);
    return abortCommand;
  };
  const execution = createTransportExecution(
    streamId,
    callbacks,
    (delivery) => {
      if (transportTerminal || cancellation) return;
      cancellation = delivery;
      void requestAbort();
    },
  );
  const reportAuditFailure = (error: unknown): void => {
    transportTerminal = true;
    releaseListeners();
    void requestAbort();
    void attemptAiAuditPersistenceFailureTerminal(audit, {
      persistenceError: error,
      partialResponse: { text, thinking },
      metadata: {
        transport: "chat-stream",
        transportAbortRequested: true,
        terminalRecoveryBypassedFailedQueue: true,
      },
    });
    const message = `AI audit persistence failed: ${error instanceof Error ? error.message : String(error)}`;
    execution.finish(
      { status: "failed", source: "audit", message },
      execution.delivery((subscriber) => subscriber.onError(message)),
    );
  };
  const auditQueue = createOrderedStreamAuditBatchQueue<AiAuditPartialInput>({
    persistBatch: (items) => recordAiAuditPartials(audit, items),
    onPersistenceFailure: reportAuditFailure,
  });
  try {
    unlisteners.push(
      await listen<StreamChunkPayload>("chat:stream-chunk", (payload) => {
        if (transportTerminal || payload.streamId !== streamId) return;
        const notify = execution.delivery((subscriber) => {
          if (payload.block_type === "thinking")
            subscriber.onThinkingDelta(payload.delta);
          else subscriber.onTextDelta(payload.delta);
        });
        streamSequence += 1;
        if (payload.block_type === "thinking") {
          thinking += payload.delta;
        } else {
          text += payload.delta;
        }
        const partial: AiAuditPartialInput = {
          receivedAt: Date.now(),
          response: {
            streamSequence,
            blockType: payload.block_type,
            delta: payload.delta,
          },
        };
        auditQueue.enqueue(partial, notify);
      }),
    );
    unlisteners.push(
      await listen<StreamDonePayload>("chat:stream-done", (payload) => {
        if (transportTerminal || payload.streamId !== streamId) return;
        transportTerminal = true;
        const info = Object.freeze({
          stopReason: payload.stop_reason,
          inputTokens: payload.input_tokens,
          outputTokens: payload.output_tokens,
          cost: payload.cost,
          cacheReadTokens: payload.cache_read_tokens,
          cacheWriteTokens: payload.cache_write_tokens,
        });
        const notify = execution.delivery((subscriber) =>
          subscriber.onDone(info),
        );
        auditQueue.close(
          async () => {
            const abortReceipt = cancellation
              ? await requestAbort()
              : {
                  abortCommandAcknowledged: false,
                  transportTerminationObserved: true,
                };
            if (payload.stop_reason === "stopped") {
              await cancelAiAuditExecution(audit, {
                reason: "stopped",
                partialResponse: { text, thinking },
                metadata: {
                  transportAbortRequested: cancellation !== undefined,
                  abortCommandAcknowledged:
                    abortReceipt.abortCommandAcknowledged,
                  transportTerminationObserved: true,
                  providerAbortReceiptObserved: false,
                  ...(cancellation
                    ? {
                        ...cancellation,
                        auditObservationContinuedUntilTransportTerminal: true,
                        hardProcessKillMayLeaveDispatchedWithoutTerminal: true,
                      }
                    : {}),
                },
              });
              return;
            }
            await completeAiAuditExecution(audit, {
              response: {
                text,
                thinking,
                stopReason: payload.stop_reason,
              },
              usage: {
                inputTokens: payload.input_tokens ?? null,
                outputTokens: payload.output_tokens ?? null,
                cost: payload.cost ?? null,
                cacheReadTokens: payload.cache_read_tokens ?? null,
                cacheWriteTokens: payload.cache_write_tokens ?? null,
                stopReason: payload.stop_reason,
              },
              ...(cancellation
                ? {
                    metadata: {
                      transportAbortRequested: true,
                      abortCommandAcknowledged:
                        abortReceipt.abortCommandAcknowledged,
                      transportTerminationObserved: true,
                      providerAbortReceiptObserved: false,
                      ...cancellation,
                      auditObservationContinuedUntilTransportTerminal: true,
                      abortRacedWithProviderCompletion: true,
                    },
                  }
                : {}),
            });
          },
          () => {
            releaseListeners();
            execution.finish(
              {
                status: info.stopReason === "stopped" ? "stopped" : "completed",
                info,
                text,
                thinking,
              },
              notify,
            );
          },
        );
      }),
    );
    unlisteners.push(
      await listen<StreamErrorPayload>("chat:stream-error", (payload) => {
        if (transportTerminal || payload.streamId !== streamId) return;
        transportTerminal = true;
        const notify = execution.delivery((subscriber) =>
          subscriber.onError(payload.message),
        );
        auditQueue.close(
          async () => {
            const abortReceipt = cancellation ? await requestAbort() : null;
            // L-6 (DR-DA2-35): Main's synthesized stage-2 terminal.
            const stopMetadata = profileActivationStopAuditMetadata(
              payload.message,
            );
            await failAiAuditExecution(audit, {
              error: { name: "ProviderError", message: payload.message },
              partialResponse: { text, thinking },
              ...(abortReceipt || stopMetadata
                ? {
                    metadata: {
                      ...(abortReceipt
                        ? {
                            transportAbortRequested: true,
                            abortCommandAcknowledged:
                              abortReceipt.abortCommandAcknowledged,
                            transportTerminationObserved: true,
                            providerAbortReceiptObserved: false,
                            ...cancellation,
                            auditObservationContinuedUntilTransportTerminal: true,
                            abortRacedWithProviderFailure: true,
                          }
                        : {}),
                      ...stopMetadata,
                    },
                  }
                : {}),
            });
          },
          () => {
            releaseListeners();
            execution.finish(
              {
                status: "failed",
                source: "transport",
                message: payload.message,
              },
              notify,
            );
          },
        );
      }),
    );
  } catch (error) {
    unlisteners.forEach((unlisten) => unlisten());
    await failAiAuditExecution(audit, {
      error: auditErrorSnapshot(error),
      metadata: { phase: "listener-setup", providerDispatched: false },
    });
    throw error;
  }

  try {
    await markAiAuditDispatched(
      audit,
      beforeIpcDispatchDetails("send_chat_message_stream"),
    );
  } catch (error) {
    unlisteners.forEach((unlisten) => unlisten());
    throw error;
  }

  if (attempt && !(await attempt.confirm(audit))) {
    releaseListeners();
    return notDispatched;
  }
  // IPC 待ち中の停止で cleanup が先に購読を外すと、未送信の終端が回に届かない。
  let accepted!: () => void;
  const admission =
    attempt &&
    new Promise<void>((resolve) => {
      accepted = resolve;
    });
  const dispatch = attempt
    ? invoke<void | typeof notDispatched>("send_chat_message_stream", args, {
        allow: () => {
          if (!allowCheckedSend(attempt, streamId, onSendAccepted))
            return false;
          accepted();
          return true;
        },
        cancelledValue: notDispatched,
      })
    : invoke<void>("send_chat_message_stream", args);
  const settled = dispatch.then(
    async (result) => {
      if (result !== notDispatched || transportTerminal) return;
      transportTerminal = true;
      releaseListeners();
      try {
        await cancelAiAuditExecution(audit, {
          reason: "context-excluded",
          metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
        });
      } catch (error) {
        reportAuditFailure(error);
        return;
      }
      const { message } = new AiVisibilityUnconfirmedError();
      execution.finish(
        { status: "failed", source: "transport", message },
        execution.delivery((subscriber) => subscriber.onError(message)),
      );
    },
    async (error: unknown) => {
      // Error is also emitted as chat:stream-error from Rust, but handle here too
      if (transportTerminal) return;
      transportTerminal = true;
      const message = error instanceof Error ? error.message : String(error);
      const notify = execution.delivery((subscriber) =>
        subscriber.onError(message),
      );
      auditQueue.close(
        async () => {
          const abortReceipt = cancellation ? await requestAbort() : null;
          await failAiAuditExecution(audit, {
            error: auditErrorSnapshot(error),
            partialResponse: { text, thinking },
            ...(abortReceipt
              ? {
                  metadata: {
                    transportAbortRequested: true,
                    abortCommandAcknowledged:
                      abortReceipt.abortCommandAcknowledged,
                    transportTerminationObserved:
                      abortReceipt.transportTerminationObserved,
                    providerAbortReceiptObserved: false,
                    ...cancellation,
                    auditObservationContinuedUntilTransportTerminal: true,
                  },
                }
              : {}),
          });
        },
        () => {
          releaseListeners();
          execution.finish(
            { status: "failed", source: "transport", message },
            notify,
          );
        },
      );
      // 監査の書込み中に停止されても、終端が届く前に呼出し元が購読を外さない。
      await execution.handle.result;
    },
  );

  if (admission) await Promise.race([admission, settled]);
  return execution;
}

export async function startChatMessageStream(
  ...args: Parameters<typeof openChatMessageStream>
): Promise<TransportExecutionHandle> {
  return (await openChatMessageStream(...args)).handle;
}

export async function sendChatMessageStream(
  ...args: Parameters<typeof startChatMessageStream>
): Promise<() => void> {
  return (await openChatMessageStream(...args)).legacyCleanup;
}

/** Abort an in-progress streaming response. */
export async function abortChatStream(
  streamId: string,
): Promise<StreamAbortReceipt> {
  try {
    const receipt = await invoke<Partial<StreamAbortReceipt>>(
      "abort_chat_stream",
      { streamId },
    );
    return {
      abortCommandAcknowledged: receipt?.abortCommandAcknowledged === true,
      transportTerminationObserved:
        receipt?.transportTerminationObserved === true,
    };
  } catch {
    return {
      abortCommandAcknowledged: false,
      transportTerminationObserved: false,
    };
  }
}

export async function sendAgentRequest(
  request: Record<string, unknown>,
  audit: AiAuditExecutionHandle,
  signal?: AbortSignal,
  allowDispatch?: () => boolean,
  attempt?: SendAttempt<ChatSystem>,
  onSendAccepted?: ChatSendContext["onSendAccepted"],
): Promise<AgentLLMResponse | typeof notDispatched> {
  const command = "send_agent_message";
  const cancelledValue = Symbol("send-authority-lost");
  type Result = AgentLLMResponse | typeof cancelledValue | typeof notDispatched;
  let excludedBeforeDispatch = false;
  let dispatched = !attempt;
  const response = await runStoppableAgentSend<Result>(
    signal,
    audit,
    async () => {
      if (attempt && !(await attempt.confirm(audit))) return notDispatched;
      return allowDispatch || attempt
        ? invoke<Result>(command, request, {
            allow: () => {
              if (!(allowDispatch?.() ?? true)) return false;
              if (!attempt) return true;
              if (signal?.aborted) return false;
              dispatched = allowCheckedSend(
                attempt,
                audit.executionId,
                onSendAccepted,
              );
              excludedBeforeDispatch = !dispatched;
              return dispatched;
            },
            cancelledValue,
          })
        : invoke<AgentLLMResponse>(command, request);
    },
    () => dispatched,
  );
  if (response === cancelledValue) {
    if (excludedBeforeDispatch) {
      await cancelAiAuditExecution(audit, {
        reason: "context-excluded",
        metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
      });
      throw new AiVisibilityUnconfirmedError();
    }
    await cancelAiAuditExecution(audit, {
      reason: "send-authority-lost",
      metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
    });
    throw new Error("send-authority-lost");
  }
  return response;
}

/**
 * agent の送信を行い、失敗を監査に記録する。「停止」（signal）で中断する。中断の入口は
 * stream と同じ abort_chat_stream。起動時の chunk に入れないため、この遅延の module に置く。
 * Native が停止の印を返した失敗だけを cancelled にし、停止の後の別の失敗は failed。
 */
export async function runStoppableAgentSend<T>(
  signal: AbortSignal | undefined,
  audit: AiAuditExecutionHandle,
  send: () => Promise<T>,
  canAbort: () => boolean = () => true,
): Promise<T> {
  let aborting: ReturnType<typeof abortChatStream> | undefined;
  const requestAbort = (): void => {
    if (!canAbort()) return;
    aborting ??= abortChatStream(audit.executionId).then((receipt) => {
      if (!receipt.abortCommandAcknowledged) {
        debugLog.warn(
          "ChatApi",
          "abort agent send",
          "abort command was not acknowledged",
        );
      }
      return receipt;
    });
  };
  signal?.addEventListener("abort", requestAbort);
  try {
    // 送る前に停止済みなら、先に中断を届ける（Native は通信しない）。
    if (signal?.aborted) {
      requestAbort();
      await aborting;
    }
    return await send();
  } catch (error) {
    // Native の停止の失敗は本文が印だけ。provider の本文が同じ語を含んでも停止にしない。
    if (
      signal?.aborted &&
      error instanceof Error &&
      error.message === AI_REQUEST_STOPPED_BY_USER
    ) {
      const receipt = await aborting;
      await cancelAiAuditExecution(audit, {
        reason: "stopped",
        metadata: {
          transportAbortRequested: true,
          abortCommandAcknowledged: receipt?.abortCommandAcknowledged ?? false,
          transportTerminationObserved: true,
          providerAbortReceiptObserved: false,
        },
      });
      // 利用者の停止の拒否は名前も code も持たない（IPC では UNKNOWN）。読みの失敗の
      // 記録が停止として読めるよう、停止の印を付けて投げ直す。message・name・原因は保つ。
      throw Object.assign(new Error(error.message), {
        name: error.name,
        code: AGENT_TOOL_STOP_CODE,
        cause: error,
      });
    }
    await failAiAuditExecution(audit, { error: auditErrorSnapshot(error) });
    throw error;
  } finally {
    signal?.removeEventListener("abort", requestAbort);
  }
}
