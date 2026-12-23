/**
 * A/B 比較ハーネスの surface 別アダプタ (③)。
 *
 * harness (abHarness.ts) の `AbDispatcher` 実装を 2 種類提供する:
 *  - chat   : 非ストリーミング send_chat_message を 1 回 (model override 付き)。
 *             **ライブ ChatPanel の単一ストリーム描画には一切触れない** — 専用の
 *             比較サーフェスから 2 構成を並列に投げるためだけの経路。
 *  - inline : streamInlineAiText を 1 回 (既に model override 対応・usage 記録込み)。
 *
 * いずれも各生成ごとに recordAiUsage を「呼ぶだけ」(本体改変なし)。
 */

import {
  aiPolicyStopText,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import { sendChatMessageOnceAb } from "@/features/chat/chatApi";
import i18next from "@/lib/i18n";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { streamInlineAiText } from "@/features/editor/beat/streamInlineAiText";
import { inlineAiPromptDocument } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import type {
  AbConfig,
  AbDispatchContext,
  AbDispatcher,
  AbMessage,
  AbRunResult,
} from "./abHarness";
import { resolveSlotApiVariant } from "./abConfig";

/**
 * 送信前の再照合の結果。`visibility` は AI に見せてよいかの設定が変わった（または読めない）時、
 * `changed` は文の組み立てが変わった時（照合で止めた時とは別の理由）。
 */
export type AbRecheckResult = "ok" | "visibility" | "changed";

export interface ChatAbGuard {
  canSend: () => boolean;
  recheck: () => Promise<AbRecheckResult>;
}

/** 照合で止めた時だけ、AI に見せてよいかの文を出す。ほかの理由は今の文のまま。 */
function chatStopText(reason: Exclude<AbRecheckResult, "ok">): string {
  return i18next.t(
    reason === "visibility"
      ? "aiVisibility.unconfirmed"
      : "abTest.buildPromptFailed",
  );
}

const PARALLEL_SENDS = 4; // src/lib/ipcQueue.ts の MAX_CONCURRENT と同じ本数。

function resolveAbProjectAuthority(
  factoryProjectId: string | null | undefined,
  dispatchProjectId: string | null,
): string | null {
  const normalizedFactoryProjectId = factoryProjectId?.trim() || null;
  if (
    factoryProjectId !== undefined &&
    normalizedFactoryProjectId !== dispatchProjectId
  ) {
    throw new Error(
      `AI_AUDIT_PROJECT_CHANGED: expected ${normalizedFactoryProjectId ?? "workspace"}, active ${dispatchProjectId ?? "workspace"}`,
    );
  }
  return dispatchProjectId;
}

/**
 * chat surface の dispatcher。1 構成 = 非ストリーミング 1 ショット。
 * provider override (枠ごとの別プロバイダ) を per-call で渡す。provider を上書きする
 * 枠は API 経路 (variant) も枠の provider に合わせて解決する (Sakana=responses)。
 * usage は project スコープを明示するため projectId を渡せる。
 */
export function createChatAbDispatcher(
  projectId?: string | null,
  guardRef?: { readonly current: ChatAbGuard | null },
): AbDispatcher {
  const active = new Set<Promise<AbRunResult>>();
  return async (messages, config, context) => {
    const guard = guardRef?.current;
    while (guard && active.size >= PARALLEL_SENDS) {
      await Promise.race(active);
      const recheck = await guard.recheck();
      if (recheck !== "ok") return { ok: false, error: chatStopText(recheck) };
    }
    const task = sendOne(messages, config, context, guard);
    active.add(task);
    try {
      return await task;
    } finally {
      active.delete(task);
    }
  };

  async function sendOne(
    messages: AbMessage[],
    config: AbConfig,
    slotContext: AbDispatchContext,
    guard: ChatAbGuard | null | undefined,
  ): Promise<AbRunResult> {
    let blocked = false;
    try {
      const auditProjectId = resolveAbProjectAuthority(
        projectId,
        slotContext.projectId,
      );
      const provider = config.provider?.trim() || undefined;
      const apiVariant = resolveSlotApiVariant(config);
      // 提供元を指定しない枠 (既定の提供元で送る) と OpenAI 互換の枠だけ endpoint override を
      // 糸通しする。互換以外を明示した枠では接続先を運ばない。
      const endpointId =
        provider === undefined || provider === "openai-compatible"
          ? config.endpointId?.trim() || undefined
          : undefined;
      const res = await sendChatMessageOnceAb(
        messages,
        {
          projectId: auditProjectId,
          expectedWorkspacePath: slotContext.expectedWorkspacePath,
          pathId: "ab_chat",
          operationId: slotContext.operationId,
          ...(guard && {
            ipcDispatchGuard: {
              allow: () => {
                blocked = !guard.canSend();
                return !blocked;
              },
              cancellationReason: "send-authority-lost",
            },
          }),
          metadata: {
            slotIndex: slotContext.slotIndex,
            configFingerprint: slotContext.configFingerprint,
          },
        },
        config.model,
        provider,
        apiVariant,
        endpointId,
      );
      void recordAiUsage({
        surface: "chat",
        model: config.model ?? undefined,
        tokensIn: res.inputTokens,
        tokensOut: res.outputTokens,
        projectId: auditProjectId ?? undefined,
        metadata: { abTest: true, provider: provider ?? null },
      });
      return { ok: true, text: res.text };
    } catch (err) {
      // 送出の直前の canSend（押下時の設定）が外れた時は、AI に見せてよいかの照合で止めた。
      if (blocked) return { ok: false, error: chatStopText("visibility") };
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

/**
 * inline / beat surface の dispatcher。streamInlineAiText が model override と
 * usage 記録 (surface: inline_ai) を内包しているのでそのまま委譲する。
 * usage は project スコープを明示するため projectId を渡せる。
 */
export function createInlineAbDispatcher(
  projectId?: string | null,
): AbDispatcher {
  return async (messages, config, context): Promise<AbRunResult> => {
    const slotContext = context;
    const auditProjectId = resolveAbProjectAuthority(
      projectId,
      slotContext.projectId,
    );
    const key = inlineAiPromptDocument(messages);
    if (key?.kind === "tree" && (await blockHiddenNote(key.id)))
      return { ok: false, error: i18next.t("inlineAi.noteHidden") };
    // 枠は順番に送るので、前の枠を待つ間に方針が変わったら残りは送らない。
    if (isAiFeatureBlockedByPolicy("bodyWrite")) {
      return {
        ok: false,
        error:
          aiPolicyStopText("bodyWrite") ??
          i18next.t("aiPolicy.disabledReason.policy"),
      };
    }
    const res = await streamInlineAiText(messages, {
      model: config.model ?? undefined,
      usageSurface: "inline_ai",
      projectId: auditProjectId,
      auditExpectedWorkspacePath: slotContext.expectedWorkspacePath,
      auditPathId: "ab_inline",
      auditOperationId: slotContext.operationId,
      auditMetadata: {
        slotIndex: slotContext.slotIndex,
        configFingerprint: slotContext.configFingerprint,
      },
    });
    if (res.ok) return { ok: true, text: res.text };
    return { ok: false, error: res.error };
  };
}
