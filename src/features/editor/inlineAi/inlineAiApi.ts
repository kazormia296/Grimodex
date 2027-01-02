import type { InlineAiCommand, InlineAiContext } from "./inlineAiTypes";
import type { DocumentKey } from "../document/documentKey";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
  isAiVisibilityUnconfirmed,
} from "./inlineAiPhaseBody";
import {
  bindInlineSendSources,
  copyInlineAiSourcesToPrompt,
  readInlineAiCodexSources,
} from "./inlineAiBodySources";
import { sendInlineAiStream } from "./inlineAiStreamLoader";
import { getEditorPrompts } from "@/prompts/index";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { serializePromptMessages } from "@/features/attribution/generationLogApi";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { useTreeStore } from "@/features/tree/treeStore";
import { requireAuditProjectId } from "@/features/ai-audit/projectScope";

export function buildSystemPrompt(
  command: InlineAiCommand,
  ctx: InlineAiContext,
  lang = "ja",
): string {
  return getEditorPrompts(lang).inlineAi.buildSystemPrompt(command, ctx);
}

export function buildUserPrompt(
  command: InlineAiCommand,
  ctx: InlineAiContext,
  lang = "ja",
): string {
  return getEditorPrompts(lang).inlineAi.buildUserPrompt(command, ctx);
}

/**
 * インライン AI をストリーミング実行する。
 * - chunk 受信のたびに `onChunk` が呼ばれる（真のストリーミング）
 * - `signal.aborted` になるとバックエンドに abort コマンドを送る
 * - Promise は `stop_reason === "stopped"` でも resolve し、呼び出し側で中止と
 *   通常終了を区別できるよう `stopReason` を返す
 */
export async function generateInlineAi(
  command: InlineAiCommand,
  context: InlineAiContext,
  onChunk: (chunk: string) => void,
  signal?: AbortSignal,
  lang = "ja",
  documentKey?: DocumentKey | null,
): Promise<{
  text: string;
  model: string;
  stopReason: string;
  promptText: string;
}> {
  const render = (ctx: InlineAiContext) => [
    { role: "system", content: buildSystemPrompt(command, ctx, lang) },
    { role: "user", content: buildUserPrompt(command, ctx, lang) },
  ];
  const messages = render(context);
  let sentMessages = messages;
  copyInlineAiSourcesToPrompt(context, messages[0]);
  const codex = readInlineAiCodexSources(context);
  const without = codex?.without;
  if (codex && without)
    bindInlineSendSources(messages[0], codex, (ids) => {
      sentMessages = render(without(ids));
      return sentMessages;
    });
  if (documentKey) bindInlineAiPrompt(messages, documentKey);

  // 機能別モデル: inline ロールが設定されていればそれを使い、未設定なら
  // 既定モデル（Rust が settings.model に解決）。未設定時 byte-identical。
  // 横断割り当て時は provider/endpoint/variant も送信へ流す。
  const ov = resolveRoleSendOverride("inline_ai_stream");
  const roleModel = ov.model;

  let accumulated = "";
  const cleanupRef: { fn: (() => void) | null } = { fn: null };
  let abortRequested = false;
  let dispatched = false;
  let projectId: string | undefined;

  const result = await new Promise<{
    stopReason: string;
    inputTokens: number | null;
    outputTokens: number | null;
    cost: number | null;
  }>((resolve, reject) => {
    let settled = false;
    const resolveOnce = (value: {
      stopReason: string;
      inputTokens: number | null;
      outputTokens: number | null;
      cost: number | null;
    }): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rejectOnce = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const onAbort = () => {
      abortRequested = true;
      cleanupRef.fn?.();
      signal?.removeEventListener("abort", onAbort);
      // UI/caller settles immediately; the transport cleanup keeps its own
      // correlated audit listeners until the real done/error outcome arrives.
      resolveOnce({
        stopReason: "stopped",
        inputTokens: null,
        outputTokens: null,
        cost: null,
      });
    };
    if (signal) {
      if (signal.aborted) {
        return onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    projectId = requireAuditProjectId(useTreeStore.getState().projectId);
    sendInlineAiStream(
      messages,
      {
        projectId,
        pathId: "inline_ai_stream",
      },
      {
        onDispatch: () => {
          dispatched = true;
        },
        onTextDelta: (delta) => {
          accumulated += delta;
          onChunk(delta);
        },
        onDone: (info) => {
          signal?.removeEventListener("abort", onAbort);
          resolveOnce({
            stopReason: info.stopReason,
            inputTokens: info.inputTokens,
            outputTokens: info.outputTokens,
            cost: info.cost ?? null,
          });
        },
        onError: (message, cause) => {
          signal?.removeEventListener("abort", onAbort);
          rejectOnce(
            cause instanceof InlineAiPhaseBodyBlockedError ||
              isAiVisibilityUnconfirmed(cause)
              ? cause
              : new Error(message),
          );
        },
      },
      {
        signal,
        model: roleModel,
        apiVariant: ov.apiVariant,
        provider: ov.provider,
        endpointId: ov.endpointId,
      },
    )
      .then((c) => {
        cleanupRef.fn = c;
        if (abortRequested) c();
      })
      .catch((e: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        rejectOnce(e instanceof Error ? e : new Error(String(e)));
      });
  });

  cleanupRef.fn?.();

  // N4: インライン AI 生成の usage を台帳に記録する (model は設定値を採用)。
  if (!abortRequested || dispatched)
    void recordAiUsage({
      projectId,
      surface: "inline_ai",
      tokensIn: result.inputTokens,
      tokensOut: result.outputTokens,
      costUsd: result.cost,
    });

  return {
    text: accumulated,
    // ロール設定時はその値を返す。未設定時は従来どおりの既定ラベル
    // （settings.model を FE が知らないための暫定値。真値化は Phase 2）。
    model: roleModel ?? "claude-sonnet-4-6",
    stopReason: result.stopReason,
    promptText: serializePromptMessages(sentMessages),
  };
}
