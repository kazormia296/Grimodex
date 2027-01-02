import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { useSettingsStore } from "@/features/settings/settingsStore";
import i18next from "@/lib/i18n";
import { englishPromptsPending, loadEnglishPrompts } from "@/prompts/index";
import { sendInlineAiStream } from "@/features/editor/inlineAi/inlineAiStreamLoader";
import { isEditorBusyWithInlineAi } from "../inlineAi/inlineAiPeerGuard";
import { guardInlineAiPending } from "../inlineAi/pendingGuard";
import {
  insertGenerationLog,
  serializePromptMessages,
} from "@/features/attribution/generationLogApi";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import { beatEditorOwner, placeBeatAtEnd } from "./beatOperations";
import { documentKeyForEditor } from "../document/documentKey";
import { isGridBeatMutationRunning } from "./gridBeatMutationQueue";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
} from "../inlineAi/inlineAiPhaseBody";
import { setInlineAiCodexSources } from "../inlineAi/inlineAiBodySources";
import { type UnplacedBeat, useUnplacedBeatsStore } from "./unplacedBeatsStore";
import { buildBeatMessages } from "./beatPromptBuilder";
import { buildBeatContextForGeneration } from "./buildBeatContext";
import {
  appendBeatChunk,
  beginBeatStream,
  ensureGeneratedBlock,
} from "./insertBeatStream";
import { useTreeStore } from "@/features/tree/treeStore";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import {
  aiAuditContextForOperation,
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
} from "@/features/ai-audit/projectScope";

const DEFAULT_MODEL = "claude-sonnet-4-6";

/**
 * Fire-and-forget beat generation without React hook state.
 * Used by "Place at end and generate" from the Unplaced beat menu.
 * Errors are surfaced via toast rather than component state.
 */
export async function generateBeatOnce(
  editor: Editor,
  target: string | UnplacedBeat,
  sceneId: string,
): Promise<void> {
  const current = beatEditorOwner(editor, sceneId);
  if (!current || (await blockHiddenNote(sceneId)) || !current()) return;
  // 英語の作品の指示文が読めなければ、本文へ置く前に止める（置いた後で生成だけ止まらないように）。
  if (englishPromptsPending(useSettingsStore.getState().projectLanguage)) {
    void loadEnglishPrompts().catch(() => undefined);
    toast.error(i18next.t("chat.englishPromptsUnavailable"));
    return;
  }
  const beatId = typeof target === "string" ? target : target.id;
  if (typeof target !== "string") {
    const beat = useUnplacedBeatsStore
      .getState()
      .getBeats(sceneId)
      .find(({ id }) => id === beatId);
    // 保存値の読みの間に Grid の保存が始まったら、仮の文を本文へ持ち出さない。
    if (
      !beat ||
      isGridBeatMutationRunning(sceneId) ||
      !placeBeatAtEnd(editor, sceneId, beat)
    )
      return;
  }
  if (isEditorBusyWithInlineAi(editor)) {
    guardInlineAiPending();
    return;
  }
  // On-demand body prose generation — gate on bodyWrite like its sibling
  // useBeatGeneration.ts (the hook path). This fire-and-forget entry was the
  // one Beat path missing the gate.
  if (blockIfPolicyOff("bodyWrite")) return;
  if (blockIfUnlicensed()) return;

  const auditAuthority = captureAiOperationAuthority(
    useTreeStore.getState().projectId,
    sceneId,
  );
  const result = await buildBeatContextForGeneration(
    editor,
    beatId,
    sceneId,
    auditAuthority.projectId,
  );
  if (!result.ok) return;
  const ctx = result.ctx;
  const { instructions, beatType, beatModel } = ctx;

  const messages = buildBeatMessages({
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
  });

  // 指示の言及の名前を出した時は、送信の直前に見せてよいままかを確かめる材料を付ける。
  if (ctx.codexSources) setInlineAiCodexSources(messages[0], ctx.codexSources);
  assertAiOperationAuthorityCurrent(
    auditAuthority,
    useTreeStore.getState().projectId,
  );
  if (!current()) return;
  bindInlineAiPrompt(messages, documentKeyForEditor("scene", sceneId));

  const traceId = auditAuthority.operationId;
  // One timestamp for the whole generation so streamed chunks share an identical
  // authorship mark and merge into a single span (not one per chunk).
  const generatedAt = new Date().toISOString();
  // Single source of truth for the listener cleanup. `released` guards the
  // (theoretical) race where onDone/onError fire before the awaited Promise
  // resolves: in that case we fall through and call cleanup synchronously
  // from the .then handler instead of leaking listeners.
  let cleanup: (() => void) | null = null;
  let released = false;
  const endStream = beginBeatStream(editor);
  const release = () => {
    if (released) return;
    released = true;
    editor.off("destroy", release);
    endStream();
    cleanup?.();
    cleanup = null;
  };
  const reportError = (message: string, cause?: unknown) => {
    if (released) return;
    release();
    if (!(cause instanceof InlineAiPhaseBodyBlockedError)) toast.error(message);
  };
  editor.on("destroy", release);

  try {
    const c = await sendInlineAiStream(
      messages,
      {
        ...aiAuditContextForOperation(auditAuthority, "beat_generation"),
        pathId: "beat_generation",
      },
      {
        onDispatch: () => {
          if (released || !current()) return false;
          return !!ensureGeneratedBlock(editor, beatId) && current();
        },
        onTextDelta: (delta) => {
          if (released) return;
          try {
            const ok = appendBeatChunk(editor, beatId, delta, {
              model: beatModel ?? DEFAULT_MODEL,
              traceId,
              timestamp: generatedAt,
            });
            if (!ok) release();
          } catch (error) {
            reportError(error instanceof Error ? error.message : String(error));
          }
        },
        onDone: (info) => {
          if (released) return;
          release();
          // N4: Beat 生成 (one-shot) の usage を台帳に記録する。
          void recordAiUsage({
            projectId: auditAuthority.projectId,
            surface: "beat",
            model: beatModel ?? DEFAULT_MODEL,
            tokensIn: info.inputTokens,
            tokensOut: info.outputTokens,
            costUsd: info.cost ?? null,
            sceneNodeId: sceneId,
            traceId,
          });
          void Promise.resolve(
            insertGenerationLog({
              kind: "beat",
              commandId: beatType,
              instruction: instructions,
              sceneNodeId: sceneId,
              model: beatModel ?? DEFAULT_MODEL,
              traceId,
              promptFull: serializePromptMessages(messages),
            }),
          ).catch((err: unknown) => {
            console.warn("beat generation log failed", err);
          });
        },
        onError: reportError,
      },
      beatModel ? { model: beatModel } : undefined,
    );
    if (released) c();
    else cleanup = c;
  } catch (err) {
    reportError(err instanceof Error ? err.message : String(err), err);
  }
}
