import type { Editor } from "@tiptap/core";
import i18next from "@/lib/i18n";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { streamInlineAiText } from "./streamInlineAiText";
import { buildBeatMessages } from "./beatPromptBuilder";
import { buildBeatContextForGeneration } from "./buildBeatContext";
import { beatEditorOwner } from "./beatOperations";
import { isEditorBusyWithInlineAi } from "../inlineAi/inlineAiPeerGuard";
import { guardInlineAiPending } from "../inlineAi/pendingGuard";
import {
  englishPromptsPending,
  ensurePromptsForLanguage,
} from "@/prompts/index";
import { useTreeStore } from "@/features/tree/treeStore";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import {
  documentKeyForEditor,
  type DocumentKey,
} from "../document/documentKey";
import {
  addInlineAiBodySources,
  bindInlineSendSources,
} from "../inlineAi/inlineAiBodySources";
import {
  bindInlineAiPrompt,
  captureInlineAiBodySources,
  isInlineAiPhaseBodyBlocked,
} from "../inlineAi/inlineAiPhaseBody";
import {
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
} from "@/features/ai-audit/projectScope";

interface GenerateBeatAlternativeCallbacks {
  onStart?: () => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}

/**
 * Stream a beat alternative and save the result as a Snippet.
 * Does NOT touch the editor's generatedProseBlock — the existing prose stays.
 */
export async function generateBeatAlternative(
  editor: Editor,
  beatId: string,
  sceneId: string,
  callbacks?: GenerateBeatAlternativeCallbacks,
  documentKey: DocumentKey | null = null,
): Promise<void> {
  const current = beatEditorOwner(editor, sceneId);
  if (!current) return;
  const bodySources = captureInlineAiBodySources(documentKey);
  // 項目では段階が切り替わる前に同期で本文を取得する。
  if (documentKey?.kind !== "codex" && (await blockHiddenNote(sceneId))) return;
  if (!current()) return;
  if (isEditorBusyWithInlineAi(editor)) {
    guardInlineAiPending();
    return;
  }
  // 兄弟経路 (generateBeatOnce / useBeatGeneration) と同じ L0 ゲート。
  // ここに無いと制限中でも AI 課金だけ走り、保存 (snippetStore.create) で
  // throw して結果が捨てられる。
  if (blockIfPolicyOff("bodyWrite")) return;
  if (blockIfUnlicensed()) return;
  if (isInlineAiPhaseBodyBlocked(documentKey)) return;

  const auditAuthority = captureAiOperationAuthority(
    useTreeStore.getState().projectId,
    sceneId,
  );
  const ctxResult = await buildBeatContextForGeneration(
    editor,
    beatId,
    sceneId,
    auditAuthority.projectId,
  );
  if (!ctxResult.ok || !current()) return;
  const ctx = ctxResult.ctx;
  // 英語の作品の指示文が読めなければ、生成を止めて知らせる（日本語へは落とさない）。
  if (englishPromptsPending(ctx.lang)) {
    try {
      await ensurePromptsForLanguage(ctx.lang);
    } catch {
      callbacks?.onError?.(i18next.t("chat.englishPromptsUnavailable"));
      return;
    }
    if (!current()) return;
  }
  const {
    instructions,
    beatType,
    beatModel,
    beatModelProvider,
    beatModelVariant,
    beatModelEndpointId,
  } = ctx;

  const prompt = {
    instructions,
    beatType,
    projectTitle: ctx.projectTitle,
    sceneTitle: ctx.sceneTitle,
    sceneTextSoFar: ctx.sceneTextSoFar,
    povName: ctx.povName,
    lang: ctx.lang,
    codexSummaries: ctx.codexSummaries,
    customInstruction: useSettingsStore
      .getState()
      .get("aiPrompt.custom.beat", ""),
  };
  const messages = buildBeatMessages(prompt);
  addInlineAiBodySources(messages[0], bodySources);
  bindInlineSendSources(messages[0], ctx.alternative.sources, (ids) => {
    const filtered = ctx.alternative.without(ids);
    if (!filtered.instructions.trim()) throw new AiVisibilityUnconfirmedError();
    return buildBeatMessages({ ...prompt, ...filtered });
  });
  bindInlineAiPrompt(
    messages,
    documentKey ?? documentKeyForEditor("scene", sceneId),
  );

  callbacks?.onStart?.();

  const result = await streamInlineAiText(messages, {
    model: beatModel ?? undefined,
    // 別プロバイダのモデルを選んでいるときは provider / variant / endpoint も
    // 渡す(アクティブプロバイダの API へ誤送出させない)。継承時は全て null。
    apiVariant: beatModel ? beatModelVariant : undefined,
    provider: beatModel ? beatModelProvider : undefined,
    endpointId: beatModel ? beatModelEndpointId : undefined,
    usageSurface: "beat",
    projectId: auditAuthority.projectId,
    auditExpectedWorkspacePath: auditAuthority.expectedWorkspacePath,
    auditOperationId: auditAuthority.operationId,
    auditMetadata: { operationScopeId: auditAuthority.resourceId },
    auditPathId: "beat_alternative",
  });
  if (!result.ok) {
    if (!result.phaseBodyBlocked) callbacks?.onError?.(result.error);
    return;
  }

  const content = result.text;
  const preview = content.replace(/\n/g, " ").slice(0, 40).trimEnd();
  const title =
    preview.length < content.replace(/\n/g, " ").length
      ? `${preview}…`
      : preview || instructions.slice(0, 40);

  try {
    assertAiOperationAuthorityCurrent(
      auditAuthority,
      useTreeStore.getState().projectId,
    );
    await useSnippetStore
      .getState()
      .create(
        { title, content, sceneId, contentSource: "ai" },
        { strictReadBack: true },
      );
    callbacks?.onDone?.();
  } catch {
    callbacks?.onError?.(i18next.t("common.snippetSaveFailed"));
  }
}
