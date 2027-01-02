import * as chatApi from "@/features/chat/chatApi";
import {
  classifyStreamEnd,
  hasStreamStopReason,
} from "../../../electron/shared/chatStreamEnd";
import { cliFailureText } from "@/features/chat/cliFailureText";
// 失敗の文の識別子と訳は、初期の経路で登録する（遅延側から読むと chunk が割れて、動的 import の一覧が増えるため）。
import "@/features/chat/cliFailureTranslations";
import { aiFailureText } from "@/features/profile-egress/profileEgressAiStop";
import i18next from "@/lib/i18n";
import { rootCause } from "@/lib/debugLog";
import { IpcInvokeError, isD2aEgressDenied } from "@/lib/tauri";
import type { ProjectContext } from "@/features/chat/contextBuilder";
import { isCodexContextReadError } from "@/features/chat/context/codexContextReadError";
import { isTruncatedStopReason } from "@/features/chat/agent/agentTypes";
import type { AgentLoopResult } from "@/features/chat/agent/agentLoop";
import type { CodexAppItem } from "@/features/chat/codexAppApi";
import { useAiSettingsStore } from "@/features/chat/store";
import { fetchProjectContext as fetchProjectContextAtom } from "@/features/project/contextAtoms";
import { readDocumentRuntimeTarget } from "@/runtime/runtimeDocumentTarget";
import { replacesOriginalReply } from "./chatAssistantRowReservation";
import {
  isNormalEndWord,
  terminalWordForAgentLoop,
} from "./agentRunTerminalWord";

// ---------------------------------------------------------------------------
// D-17: Error classification and retry helpers
// ---------------------------------------------------------------------------

/** 429（レート制限）で streaming 送信を自動リトライする最大回数。 */
export const MAX_RATE_LIMIT_RETRIES = 3;

export function turnFailure(error: unknown) {
  if (isCodexContextReadError(error)) {
    return { kind: "context" as const, msg: i18next.t("common.error") };
  }
  return {
    kind: classifyError(error),
    msg: error instanceof Error ? error.message : String(error),
  };
}

function hasMastraFailureCode(message: string): boolean {
  return /\b(?:(?:MASTRA|MEMORY|AGENT_RUN|AGENT_AUDIT)_[A-Z0-9_]+|ADAPTER_CLOSED|AI_CONTEXT_WINDOW_EXCEEDED|SESSION_PLAN_REFUSED)\b/.test(
    message,
  );
}

/**
 * 入力の全体が AI の上限を超えたと明言する文と、必ず入れる焦点の文だけで入力の枠を超えた時の
 * 文（`RequiredFocusBudgetError`）だけを当てる。単独の「too long」
 * や出力の上限、道具の引数の長さ、429・401 の判定（再試行に使う分類）は当てない。
 * 分類（classifyError）は変えず、表示の文だけをこの関数で決める。
 */
export function isContextWindowOverflow(message: string): boolean {
  return (
    /\bAI_CONTEXT_WINDOW_EXCEEDED\b/.test(message) ||
    /\bcontext_length_exceeded\b/i.test(message) ||
    /\bcontext window exceeded\b/i.test(message) ||
    message.includes("required focus context exceeds the available budget")
  );
}

export function chatFailure(error: unknown, mastra = false) {
  const { kind, msg } = turnFailure(error);
  if (kind === "context") return { msg, fixed: null, kind };
  const fixed = cliFailureText(msg);
  // Ollama の割当の診断（不明・小さすぎる）は、原因と対処の文をそのまま出すため、上限超過の文に置き換えない。
  const ollamaDiagnostic =
    /OLLAMA_CONTEXT_WINDOW_(?:UNKNOWN|TOO_SMALL)|OllamaContextWindow(?:Unknown|TooSmall)|Ollama context allocation is unknown|Ollama (?:effective|model maximum) context window is/.test(
      msg,
    );
  if (!fixed && !ollamaDiagnostic && isContextWindowOverflow(msg)) {
    // 入力の全体が上限を超えたと明言する失敗は、経路によらず同じ文を出し、生のエラー文は画面にも保存にも入れない。
    const text = i18next.t("chat.contextLimitExceeded");
    return { msg: text, fixed: text, kind: null };
  }
  if (
    mastra &&
    !fixed &&
    (hasMastraFailureCode(msg) ||
      (error instanceof IpcInvokeError && error.code.startsWith("IPC_")))
  ) {
    // 予約済みの返答にも msg が残るため、表示と同じ文を渡す。
    const text = i18next.t("common.error");
    return { msg: text, fixed: text, kind: null };
  }
  return { msg, fixed, kind: fixed ? null : kind };
}

export function classifyError(
  e: unknown,
): "auth" | "rate_limit" | "network" | "context_length" | "unknown" {
  const msg = e instanceof Error ? e.message : String(e);
  if (/401|unauthorized|authentication|api\.key|invalid\.key/i.test(msg))
    return "auth";
  if (/429|rate.?limit|too.?many.?request/i.test(msg)) return "rate_limit";
  if (/network|connect|timeout|fetch|ECONNREFUSED/i.test(msg)) return "network";
  if (
    /AI_CONTEXT_WINDOW_EXCEEDED|OLLAMA_CONTEXT_WINDOW_(?:UNKNOWN|TOO_SMALL)|OllamaContextWindow(?:Unknown|TooSmall)|context.window.exceeded|context.length.exceeded|context allocation is unknown|effective.context.window|maximum.context|token.limit|too.long|content.too.large/i.test(
      msg,
    )
  )
    return "context_length";
  return "unknown";
}

/**
 * The toast text of a failed AI turn: the translated `key` with the error, or,
 * for one of the profile activation's AI terminals, its fixed reason instead
 * of the raw code (NIR-1 DA-2 D-10 (a), DR-DA2-34).
 */
export function aiFailureToastText(key: string, message: string): string {
  return aiFailureText(message) ?? i18next.t(key, { message });
}

/**
 * The chat panel's error of a turn that failed before its transport. A D2a
 * refusal there is often wrapped: the new conversation's `createSession`
 * (`INSERT … RETURNING`, D) is refused as generic SQL and Drizzle's message is
 * the statement with its params. It shows `rootCause`'s generic text instead,
 * never the statement, the params nor the raw marker (Negative (11);
 * DR-DA2B-R5). Any other error keeps its message.
 */
export function turnErrorText(error: unknown): string {
  if (isCodexContextReadError(error)) return i18next.t("common.error");
  if (isD2aEgressDenied(error)) return rootCause(error);
  return error instanceof Error ? error.message : String(error);
}

/**
 * Web Editor sessions must not inherit the desktop-only database model
 * default. An empty string records the truthful "not configured yet" state;
 * native runtimes keep omitting the column so their established default is
 * unchanged.
 */
export function createSessionForCurrentRuntime(
  projectId: string,
  title: string,
  nodeId?: string,
  codexAnchorId?: string,
  snippetAnchorId?: string,
) {
  const webModel =
    readDocumentRuntimeTarget() === "web"
      ? (useAiSettingsStore.getState().settings?.model ?? "")
      : undefined;
  if (webModel === undefined) {
    return chatApi.createSession(
      projectId,
      title,
      nodeId,
      codexAnchorId,
      snippetAnchorId,
    );
  }
  return chatApi.createSession(
    projectId,
    title,
    nodeId,
    codexAnchorId,
    snippetAnchorId,
    webModel,
  );
}

/**
 * user メッセージの `metadata` 文字列 (JSON) から `mentioned_scene_ids`
 * を取り出すヘルパー。regenerate 経路で per-message pin を復元するために
 * 使う。JSON parse 失敗・配列でない・空配列はすべて undefined を返す。
 */
export function parseMentionedSceneIdsFromMetadata(
  metadata: string | null | undefined,
): string[] | undefined {
  if (!metadata) return undefined;
  try {
    const obj = JSON.parse(metadata) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const ids = (obj as Record<string, unknown>).mentioned_scene_ids;
      if (Array.isArray(ids)) {
        const filtered = ids.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        );
        return filtered.length > 0 ? filtered : undefined;
      }
    }
  } catch {
    // JSON parse 失敗は単に未指定として扱う
  }
  return undefined;
}

// Project language remains transport/session metadata; context preparation
// itself resolves the project through the application composition.
export async function fetchProjectContext(
  projectId: string | null,
): Promise<ProjectContext | null> {
  return fetchProjectContextAtom(projectId);
}

export async function fetchRequiredProjectContext(
  projectId: string,
): Promise<ProjectContext> {
  const project = await fetchProjectContext(projectId);
  if (!project) {
    throw new Error("required project context is unavailable");
  }
  return project;
}
export {
  ChatTurnPersistenceError,
  createRetryableCompletedTurnPersistence,
} from "./chatTurnPersistence";
export {
  createAuthorStopToolRecords,
  createTurnRecovery,
} from "./chatTurnRecovery";

// 出典用の assistant 行の予約（書き込み tool の直前に作り、完了時に更新する）。
export {
  createAssistantReplacement,
  createAssistantRowReservation,
  replacesOriginalReply,
  historyToSend,
  sendableHistory,
  parseMetadataRecord,
} from "./chatAssistantRowReservation";
export { readSentSummaries } from "./chatSummaryRestore";

export { isTruncatedStopReason };
export {
  createDraftStream,
  rebuiltSystemRecorder,
  untilStoppedBeforeSend,
  runMastraChatStream,
  shouldUseMastraChatStream,
  normalTurnLoopOptions,
} from "./chatNormalTurnStream";
export { createTurnView } from "./chatTurnView";
export {
  holdAgentRows,
  removeTurnRows,
  markFailedReply,
  mentionedScenesMetadata,
  replaceReplyInView,
  retryOptions,
  settleReplyRow,
  userRowApi,
  withTurnRows,
} from "./chatTurnUserRow";

/**
 * Agent の turn の後に出す「続行」の理由。上限で打ち切られた turn には出し、
 * 質問上限(ask_user)は対象外（回答待ちで止まるので新予算で再開しても無意味）。
 * 出力の打ち切りの続行は `outputContinuable`（Agent モードで停止していない turn）
 * のときだけ出す。続行は Agent モードを強制するので、道具の無い公開の Web 検索の
 * turn に出すと作品を読む経路に変わる。
 */
export function agentContinuationReason(
  result: { outputTruncated: boolean; stoppedReason: string },
  outputContinuable: boolean,
): "output" | "limit" | null {
  if (result.outputTruncated) return outputContinuable ? "output" : null;
  return result.stoppedReason === "limit_calls" ||
    result.stoppedReason === "limit_tokens"
    ? "limit"
    : null;
}

/** 作り直しで元の返答が残る回は、続行の釦を出さない。 */
export function continuationReasonAfterTurn(
  turn: { regenerates: boolean; reserved: boolean; completedNormally: boolean },
  result: Parameters<typeof agentContinuationReason>[0],
  outputContinuable: boolean,
): ReturnType<typeof agentContinuationReason> {
  const keepsOriginal =
    turn.regenerates &&
    !replacesOriginalReply({
      reserved: turn.reserved,
      normalEnd: turn.completedNormally,
      // 普通に終わって続行できるのは上限に達した回で、道具の記録がある。本文の有無は区別しない。
      hasBody: true,
    });
  return keepsOriginal
    ? null
    : agentContinuationReason(result, outputContinuable);
}

/**
 * 上限の後に普通に答え終わった回も含め、最後まで普通に答え終わったか。
 * 断り・内容の制限・途中の中断で終わった回と、上限の後も道具を呼ぶ回は含まない。
 */
export function endedNormallyAfterTurn(
  result: Pick<
    AgentLoopResult,
    "stoppedReason" | "outputTruncated" | "endedEarly"
  >,
  control: Parameters<typeof terminalWordForAgentLoop>[1],
): boolean {
  return (
    !result.endedEarly &&
    isNormalEndWord(terminalWordForAgentLoop(result, control))
  );
}

/**
 * Agent の返答の終わり方の印。作り直しで元の返答と並ぶ行は、通常の経路
 * （streamAssistantMetadata）と同じ印で見分け、次の送信から除く。
 */
export function agentEndMetadata(
  result: Pick<AgentLoopResult, "outputTruncated" | "endedEarly">,
  regenerating: boolean,
): { output_truncated?: true; stop_reason?: "other" } {
  if (result.outputTruncated) return { output_truncated: true };
  return regenerating && result.endedEarly ? { stop_reason: "other" } : {};
}

export { classifyStreamEnd };
export {
  normalStreamReplyTime,
  persistNormalStreamReply,
  settleReplyInStore,
} from "./chatNormalStreamSave";

/**
 * stream の応答の行の metadata。thinking、codex app-server の記録、停止と
 * 出力の打ち切りの印をまとめる。何も無ければ undefined。
 */
export function streamAssistantMetadata(input: {
  stopReason: string;
  regenerating?: boolean;
  thinking: string;
  codex: {
    threadId: string | undefined;
    turnId: string | undefined;
    items: Map<string, CodexAppItem>;
    warnings: string[];
  } | null;
}): string | undefined {
  const metadataObj: Record<string, unknown> = {};
  if (input.thinking) {
    metadataObj.thinking_blocks = [{ thinking: input.thinking }];
  }
  const codex = input.codex;
  if (codex) {
    metadataObj.runtime = "codex-app-server";
    metadataObj.usage_source = "app-server";
    metadataObj.stop_reason = input.stopReason;
    if (codex.threadId) metadataObj.codex_thread_id = codex.threadId;
    if (codex.turnId) metadataObj.codex_turn_id = codex.turnId;
    if (codex.items.size > 0) {
      metadataObj.codex_item_ids = [...codex.items.keys()];
      metadataObj.codex_items = [...codex.items.values()].map((item) => {
        const safeItem = { ...item };
        delete safeItem.raw;
        return safeItem;
      });
    }
    if (codex.warnings.length > 0) {
      metadataObj.codex_warnings = codex.warnings;
    }
  }
  const reason = input.stopReason;
  if (classifyStreamEnd(reason) !== "normal") {
    if (reason === "stopped") metadataObj.stopped = true;
    else if (reason === "error") metadataObj.runtime_error = reason;
    else if (reason === "missing_terminal" || !hasStreamStopReason(reason))
      metadataObj.missing_terminal = true;
    else if (isTruncatedStopReason(reason)) metadataObj.output_truncated = true;
    // 元の返答と並ぶ行を通常の続きと区別する。提供元の任意の文字列は保存しない。
    else if (input.regenerating && !codex) metadataObj.stop_reason = "other";
  }
  return Object.keys(metadataObj).length > 0
    ? JSON.stringify(metadataObj)
    : undefined;
}
