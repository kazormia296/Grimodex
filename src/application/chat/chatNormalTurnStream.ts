import type { StreamCallbacks } from "@/features/chat/chatApi";
import type {
  ChatSendSources,
  ChatSystem,
} from "@/features/chat/chatSendContext";
import type { ChatStoreSet } from "./chatStoreActionPorts";
import type { ChatEnglishPromptPort } from "./chatEnglishPrompts";
import {
  getAgentToolCallBudgetForContext,
  getToolTokenBudgetForContext,
} from "@/features/chat/agent/modelLimits";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import type { ChatTurnRuntime } from "./chatTurnRuntime";
import { AgentRunCancelledBeforeTransport } from "./agentRunTerminalWord";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN } from "./mastraAgentTurnProductGate";

export function shouldUseMastraChatStream(
  agentMode: boolean,
  transport: string,
) {
  return (
    MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN && !agentMode && transport === "http"
  );
}

/**
 * 受け付ける前に停止したら、照合や IPC の枠の空きを待たずに回を終える。
 * 裏に残る要求は、IPC の直前の確認が停止を見て送らず、監査も閉じる。
 */
export function untilStoppedBeforeSend<T>(
  request: Promise<T>,
  signal: AbortSignal,
  accepted: () => boolean,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      if (!accepted()) reject(new AgentRunCancelledBeforeTransport());
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    void request
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

// 逐次送信は HTTP と回のどちらも下書きだけを約 30Hz で更新し、終端で同期反映する。
export function createDraftStream(
  set: ChatStoreSet,
  messageId: string,
  isCurrent: () => boolean,
) {
  let pending = "";
  let frame: number | null = null;
  let lastPublish = Number.NEGATIVE_INFINITY;
  const clear = () => {
    if (frame !== null && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(frame);
    frame = null;
    pending = "";
  };
  const flush = (time?: number) => {
    if (time !== undefined && time - lastPublish < 30) {
      frame = requestAnimationFrame(flush);
      return;
    }
    const chunk = pending;
    clear();
    if (!isCurrent() || !chunk) return;
    lastPublish = time ?? performance.now();
    set((state) =>
      state.streamingDraft?.messageId === messageId
        ? {
            streamingDraft: {
              messageId,
              content: state.streamingDraft.content + chunk,
            },
          }
        : {},
    );
  };
  return {
    clear,
    flush,
    append(delta: string) {
      pending += delta;
      if (frame !== null) return;
      if (typeof requestAnimationFrame === "function")
        frame = requestAnimationFrame(flush);
      else flush();
    },
  };
}

export function normalTurnLoopOptions(
  prompts: ChatEnglishPromptPort,
  language: "ja" | "en",
  route: ResolvedChatTurnRoute | null | undefined,
) {
  const contextWindow = route?.contextWindow ?? 0;
  const control = prompts.agentControl(language);
  return {
    fullyInjectedIds: [],
    tokenBudget: getToolTokenBudgetForContext(
      contextWindow,
      route?.outputBudget.responseReservationTokens ?? 0,
    ),
    maxToolCalls: getAgentToolCallBudgetForContext(contextWindow),
    contextWindow,
    language,
    callLimitMessage: control.callLimitMessage,
    tokenBudgetMessage: control.tokenBudgetMessage,
    userQuestionLimitMessage: control.userQuestionLimitMessage,
    dismissNote: control.userDismissMessage,
    onResponseText: () => {},
    transitionAgentRunning: () => {},
  };
}

/**
 * 送る直前の照合の入力。組み直して送った時は、確認用の控えに残す文を `record` に渡す。
 * 区切り（cache segments）で送る回は、区切りをつないだ文にする。
 */
export function rebuiltSystemRecorder(
  sendSources: ChatSendSources | undefined,
  systemCacheSegments: string[] | undefined,
  record: (text: string) => void,
  beginStream: () => void,
) {
  return (
    sendSources && {
      sendSources,
      onSendAccepted(next?: ChatSystem) {
        if (next) {
          record(
            systemCacheSegments && next.cacheSegments
              ? next.cacheSegments.join("") + (next.volatileTail ?? "")
              : next.prompt,
          );
        }
        beginStream();
      },
    }
  );
}

export async function runMastraChatStream(
  runtime: ChatTurnRuntime,
  // 型は動的 import の型として読む（静的な import は起動時の graph に入れない。試験の境界）。
  admission: import("./chatTurnMastraEngine").MastraTurnAdmissionInput,
  context: import("./chatTurnMastraEngine").MastraTurnExecutionContext & {
    stream: StreamCallbacks;
  },
  saved: (memorySaved: boolean) => void,
) {
  const attempt = await runtime.tryMastraTurn(admission);
  if (!attempt) throw new Error("MASTRA_AGENT_TURN_FAILED");
  try {
    if (await attempt.preflight) return;
    const outcome = await attempt.run(context).catch((error: unknown) => {
      if (context.isCurrentTurn() && context.isAuthorStopRequested?.()) {
        context.stream.onDone({ stopReason: "stopped" });
        return { kind: "cancelled" } as const;
      }
      throw error;
    });
    if (outcome.kind === "cancelled") return;
    if (outcome.kind !== "completed")
      throw new Error("MASTRA_AGENT_TURN_FAILED");
    const { response, result } = outcome;
    saved(outcome.memorySaved === true);
    if (Array.isArray(response.blocks)) {
      for (const block of response.blocks) {
        if (block.type === "thinking" && typeof block.content === "string")
          context.stream.onThinkingDelta(block.content);
      }
    }
    context.stream.onDone({
      stopReason:
        typeof response.stopReason === "string"
          ? response.stopReason
          : "end_turn",
      inputTokens: result.tokensIn ?? undefined,
      outputTokens: result.tokensOut ?? undefined,
      cost: result.cost ?? undefined,
      cacheReadTokens:
        typeof response.cacheReadTokens === "number"
          ? response.cacheReadTokens
          : undefined,
      cacheWriteTokens:
        typeof response.cacheWriteTokens === "number"
          ? response.cacheWriteTokens
          : undefined,
    });
  } finally {
    attempt.release();
  }
}
