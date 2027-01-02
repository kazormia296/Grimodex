import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { sendInlineAiStream } from "@/features/editor/inlineAi/inlineAiStreamLoader";
import { isEditorBusyWithInlineAi } from "../inlineAi/inlineAiPeerGuard";
import { guardInlineAiPending } from "../inlineAi/pendingGuard";
import { hasStagedProsePreview } from "../inlineAi/stagedProsePreview";
import {
  documentKeyForEditor,
  type DocumentKey,
} from "../document/documentKey";
import {
  addInlineAiBodySources,
  setInlineAiCodexSources,
} from "../inlineAi/inlineAiBodySources";
import {
  bindInlineAiPrompt,
  canReadInlineAiBodySources,
  captureInlineAiBodySources,
  InlineAiPhaseBodyBlockedError,
  isInlineAiBodySourceBlocked,
  isInlineAiPhaseBodyBlocked,
} from "../inlineAi/inlineAiPhaseBody";
import i18next from "@/lib/i18n";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import {
  insertGenerationLog,
  serializePromptMessages,
} from "@/features/attribution/generationLogApi";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useCodexStore } from "@/features/codex/codexStore";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import {
  isAutoStoryReady,
  type SceneTimeIndex,
} from "@/features/codex/context/sceneTimeIndex";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { buildBeatMessages, type BeatPromptInput } from "./beatPromptBuilder";
import {
  englishPromptsPending,
  ensurePromptsForLanguage,
} from "@/prompts/index";
import { replaceBeatBlock } from "./beatOperations";
import { buildBeatContextForGeneration } from "./buildBeatContext";
import {
  appendBeatChunk,
  beginBeatStream,
  ensureGeneratedBlock,
  findGeneratedBlockForBeat,
} from "./insertBeatStream";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import { buildPendingBeatsSection } from "./pendingBeatsContext";
import { inferMentionRoles } from "./inferMentionRoles";
import { extractBeatMentions } from "./extractBeatMentions";
import { extractBeatTextFromNode, mentionToText } from "./listPlacedBeats";
import {
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import { useRoleSuggestionsStore } from "./roleSuggestionsStore";
import type { RoleSuggestionEntry } from "./roleSuggestionsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import {
  aiAuditContextForOperation,
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
  type AiOperationAuthority,
} from "@/features/ai-audit/projectScope";

const DEFAULT_MODEL = "claude-sonnet-4-6";

// 許可の正本は visibleCodexForAi。同期の送信口では、その読みを古くする保存・切替だけを検出する。
function mentionVisibilityStamp(id: string): string {
  const { entries, completionTargets, selectedEntry } =
    useCodexStore.getState();
  const entry = entries.find((e) => e.id === id);
  // 詳細欄だけが先に読み直される場合もある。同じ値の項目を選ぶだけなら失効させない。
  const detail = selectedEntry?.id === id ? selectedEntry : entry;
  const completion = completionTargets.find((e) => e.id === id);
  const phaseState = usePhaseStore.getState();
  return JSON.stringify([
    entry && [entry.version, entry.contextMode],
    detail && [detail.version, detail.contextMode],
    completion && [completion.contextMode],
    phaseState.projectEpoch,
    readAiPhaseModeValue(phaseState),
    phaseState.phasesByEntry[id]
      ?.map(
        (p) =>
          [
            p.id,
            p.version,
            p.contextModeOverride,
            p.anchorNodeId,
            p.createdAt,
          ] as const,
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

function sceneOrderUnchanged(before: SceneTimeIndex): boolean {
  const { sceneTimeIndex: now, resolutionMode } = usePhaseStore.getState();
  if (before === now) return true;
  if (before.readingOrder.size !== now.readingOrder.size) return false;
  const storyKeys = (index: SceneTimeIndex) => {
    if (resolutionMode === "story") return index.inheritedStoryOrder;
    if (resolutionMode === "auto" && isAutoStoryReady(index))
      return index.explicitStoryOrder;
    return null;
  };
  const oldStory = storyKeys(before);
  const newStory = storyKeys(now);
  if ((oldStory === null) !== (newStory === null)) return false;
  // DB が解決した Phase の起点は画面に未ロードの場合もある。全ての到達可能な場面を比べる。
  for (const [id, order] of before.readingOrder) {
    if (
      order !== now.readingOrder.get(id) ||
      oldStory?.get(id) !== newStory?.get(id)
    )
      return false;
  }
  return true;
}

async function runRoleInference(
  editor: Editor,
  beatId: string,
  sceneId: string,
  lang: string,
  auditAuthority: AiOperationAuthority,
  documentKey: DocumentKey | null,
  firstMessage: object,
  isDocumentCurrent: () => boolean,
): Promise<void> {
  const readSource = () => {
    if (
      !isDocumentCurrent() ||
      editor.isDestroyed ||
      !useSettingsStore.getState().getBoolean("beat.inferRoles", true) ||
      isInlineAiPhaseBodyBlocked(documentKey) ||
      isInlineAiBodySourceBlocked(firstMessage)
    )
      return null;
    try {
      assertAiOperationAuthorityCurrent(
        auditAuthority,
        useTreeStore.getState().projectId,
      );
    } catch {
      return null;
    }
    const linked = findGeneratedBlockForBeat(editor, beatId);
    if (!linked) return null;
    const { nodeBefore: beat, nodeAfter: block } = editor.state.doc.resolve(
      linked.blockPos,
    );
    return beat && block ? { beat, block } : null;
  };
  const initial = readSource();
  if (!initial) return;
  useRoleSuggestionsStore.getState().clearBeat(beatId, sceneId);
  if (!initial.block.textContent.trim()) return;

  const readMentions = () =>
    extractBeatMentions(editor.state.doc).filter((m) => m.beatId === beatId);
  const ids = readMentions().map((m) => m.codexId);
  if (!ids.length) return;
  const { sceneTimeIndex } = usePhaseStore.getState();
  const stamps = new Map(ids.map((id) => [id, mentionVisibilityStamp(id)]));
  const visible = await visibleCodexForAi(ids, {
    projectId: auditAuthority.projectId,
    sceneId,
  });
  if (!visible.ids.length) return;
  const source = readSource();
  if (!source || source.block !== initial.block) return;
  const generatedProse = source.block.textBetween(
    0,
    source.block.content.size,
    "\n",
    " ",
  );
  if (!generatedProse.trim()) return;

  const allowed = new Set(visible.ids);
  // 名前は全件の一覧から引く（絞り込みの結果の entries には無い項目も、見せてよければ名前を出す）。
  const nameTargets = useCodexStore.getState().completionTargets;
  const mentions = readMentions()
    .filter((m) => allowed.has(m.codexId))
    .map((m) => ({
      codexId: m.codexId,
      name: nameTargets.find((t) => t.id === m.codexId)?.name ?? m.codexId,
      currentRole: m.role,
    }));

  const visibilityCurrent = () =>
    sceneOrderUnchanged(sceneTimeIndex) &&
    mentions.every(
      (m) => stamps.get(m.codexId) === mentionVisibilityStamp(m.codexId),
    );
  if (!mentions.length || !visibilityCurrent()) return;
  const requestCurrent = () => {
    const current = readSource();
    // PM ノードは不変。別の場所の編集で位置がずれても、この本文と指示が残ればよい。
    return (
      current?.block === source.block &&
      current.beat.content.eq(source.beat.content) &&
      visibilityCurrent()
    );
  };
  if (
    (await blockHiddenNote(sceneId)) ||
    !(await canReadInlineAiBodySources(firstMessage)) ||
    !requestCurrent()
  )
    return;
  // 指示文の言及は、見せてよい項目の今の名前だけを出す。それ以外（非公開・確かめられない）は空文字。
  const allowedNames = new Map(
    nameTargets
      .filter((target) => allowed.has(target.id))
      .map((target) => [target.id, target.name] as const),
  );
  const suggestions = await inferMentionRoles(
    {
      beatInstructions: extractBeatTextFromNode(source.beat, (attrs) =>
        isCodexMentionAttrs(attrs)
          ? codexMentionText(String(attrs?.id ?? ""), allowedNames)
          : mentionToText(attrs),
      ),
      generatedProse,
      mentions,
      auditAuthority,
      documentKey,
      isDocumentCurrent: requestCurrent,
    },
    lang,
  );

  // Apply confidence threshold and exclude same-role / hallucinated suggestions.
  // Build a Map first so unknown codexIds returned by the AI are safely
  // rejected in O(1) rather than crashing via non-null assertion.
  const beatMentionMap = new Map(mentions.map((m) => [m.codexId, m]));
  const threshold = useSettingsStore
    .getState()
    .getNumber("beat.roleInferenceConfidenceThreshold", 0.7);
  const filtered = suggestions.filter((s) => {
    const bm = beatMentionMap.get(s.codexId);
    return (
      bm !== undefined && s.confidence >= threshold && s.role !== bm.currentRole
    );
  });
  if (filtered.length === 0 || !requestCurrent()) return;

  const entries: RoleSuggestionEntry[] = filtered.map((s) => {
    const bm = beatMentionMap.get(s.codexId)!; // safe: all passed the filter above
    return {
      sceneId,
      codexId: s.codexId,
      name: bm.name,
      currentRole: bm.currentRole,
      suggestedRole: s.role,
      confidence: s.confidence,
      status: "pending",
    };
  });

  useRoleSuggestionsStore.getState().setSuggestions(beatId, entries);
}

export type BeatGenerationStatus = "idle" | "generating" | "error";

export interface BeatGenerationState {
  status: BeatGenerationStatus;
  error: string | null;
}

const INITIAL_STATE: BeatGenerationState = {
  status: "idle",
  error: null,
};

/**
 * Hook for one Beat's generation lifecycle.
 *
 * Reads scene context from stores, builds prompts via beatPromptBuilder,
 * streams via the existing inline-ai Tauri pipeline, and writes chunks into
 * the linked generatedProseBlock with AuthorshipMark='ai'.
 *
 * Each call to `generate()` creates (or reuses) the generatedProseBlock and
 * appends streaming text. Regeneration replaces the block after the send checks.
 */
export function useBeatGeneration(
  editor: Editor | null,
  beatId: string,
  sceneId: string | null,
  documentKey: DocumentKey | null = null,
  isDocumentCurrent?: (key: DocumentKey | null) => boolean,
) {
  const [state, setState] = useState<BeatGenerationState>(INITIAL_STATE);
  // Single source of truth for the active stream's cleanup. Held in a ref so
  // onDone / onError / re-entrant generate() can read+clear it without going
  // through React state (which is async and would race with chunk events).
  const cleanupRef = useRef<(() => void) | null>(null);
  // 役割推定は本文 stream の release 後にも続くため、世代は別に照合する。
  const roleGeneration = useRef(0);
  const releaseCleanup = useCallback(() => {
    roleGeneration.current++;
    cleanupRef.current?.();
  }, []);

  // Tear down active listeners when the NodeView unmounts (otherwise a beat
  // deleted mid-stream leaves event listeners alive forever).
  useEffect(() => releaseCleanup, [editor, beatId, sceneId, releaseCleanup]);

  async function generate(regenerate = false) {
    if (!editor || !sceneId) return;
    if (cleanupRef.current) return;

    let endStream: (() => void) | undefined;
    let streamCleanup: (() => void) | undefined;
    const release = () => {
      if (!isActive()) return;
      cleanupRef.current = null;
      editor.off("destroy", release);
      endStream?.();
      streamCleanup?.();
    };
    const isActive = () => cleanupRef.current === release;
    const reportError = (message: string, cause?: unknown) => {
      if (!isActive()) return;
      release();
      setState({
        status: "error",
        error: cause instanceof InlineAiPhaseBodyBlockedError ? null : message,
      });
    };
    cleanupRef.current = release;
    editor.on("destroy", release);

    const current = () =>
      isActive() &&
      !editor.isDestroyed &&
      editor.isEditable &&
      (isDocumentCurrent?.(documentKey) ?? true);
    function initialBeatBodySources() {
      return captureInlineAiBodySources(documentKey);
    }
    try {
      const initialSources = initialBeatBodySources();
      if (
        (await blockHiddenNote(sceneId)) ||
        !current() ||
        isInlineAiPhaseBodyBlocked(documentKey)
      )
        return;
      if (isEditorBusyWithInlineAi(editor)) {
        guardInlineAiPending();
        return;
      }
      if (blockIfPolicyOff("bodyWrite") || blockIfUnlicensed()) return;
      const linkedBlock = () => {
        const block = findGeneratedBlockForBeat(editor, beatId);
        return block && editor.state.doc.nodeAt(block.blockPos);
      };
      const original = regenerate ? linkedBlock() : null;
      if (
        original?.attrs.modified === true &&
        !window.confirm(i18next.t("editor.beat.regenerateConfirm"))
      )
        return;
      const generation = ++roleGeneration.current;
      const doc = editor.state.doc;
      const auditAuthority = captureAiOperationAuthority(
        useTreeStore.getState().projectId,
        sceneId,
      );
      // ノートの確認中に、分割相手の本文が反映されることがある。
      const bodySources = [
        ...initialSources,
        ...captureInlineAiBodySources(documentKey),
      ];
      const result = await buildBeatContextForGeneration(
        editor,
        beatId,
        sceneId,
        auditAuthority.projectId,
      );
      if (!isActive() || editor.isDestroyed) return;
      if (!result.ok) {
        // Only the missing-instructions case surfaces as an error; a vanished
        // beat (deleted mid-flight) stays silent like before.
        if (result.reason === "empty-instructions") {
          setState({
            status: "error",
            error: "Beat has no instructions",
          });
        }
        return;
      }
      const ctx = result.ctx;
      const { instructions, beatType, node } = ctx;

      // C-2: Build "pending beats" section if injection is enabled.
      const injectEnabled = useSettingsStore
        .getState()
        .getBoolean("beat.injectIntoContext", true);
      let pendingBeatsSection: string | undefined;
      // 予定ビートの言及で今の名前を出したもの。送信の直前の照合に加える。
      let pendingNamedMentionIds: string[] = [];
      if (injectEnabled) {
        const input = {
          sceneDocJson: doc.toJSON(),
          unplacedBeats: useUnplacedBeatsStore.getState().getBeats(sceneId),
          currentBeatId: beatId,
          scenePovCharacterId: node?.povCharacterId ?? null,
        };
        const povIds = new Set<string>();
        const mentionIds = new Set<string>();
        pendingBeatsSection = buildPendingBeatsSection({
          ...input,
          resolveCharacterName: (id) => {
            povIds.add(id);
            return null;
          },
          resolveMentionName: (id) => {
            mentionIds.add(id);
            return null;
          },
        });
        const codexIds = [...new Set([...povIds, ...mentionIds])];
        if (codexIds.length > 0) {
          const visible = await visibleCodexForAi(codexIds, {
            projectId: auditAuthority.projectId,
            sceneId,
          });
          if (!isActive() || editor.isDestroyed) return;
          const allowed = new Set(visible.ids);
          // 名前は全件の一覧から、判定を通った項目の今の名前だけを引く。
          const targets = useCodexStore.getState().completionTargets;
          const nameOf = (id: string) =>
            allowed.has(id)
              ? (targets.find((t) => t.id === id)?.name ?? null)
              : null;
          const namedMentionIds = new Set<string>();
          pendingBeatsSection = buildPendingBeatsSection({
            ...input,
            resolveCharacterName: nameOf,
            resolveMentionName: (id) => {
              const name = nameOf(id);
              if (name) namedMentionIds.add(id);
              return name;
            },
          });
          pendingNamedMentionIds = [...namedMentionIds];
        }
      }

      // 英語の作品で指示文が読めていなければ、本文の生成を始める前に画面に見える失敗にする。
      // 役割推定は本文の生成の後にだけ来るので、この守りの内側に入る。
      if (englishPromptsPending(ctx.lang)) {
        try {
          await ensurePromptsForLanguage(ctx.lang);
        } catch {
          reportError(i18next.t("chat.englishPromptsUnavailable"));
          return;
        }
        if (!current()) return;
      }
      const promptInput: BeatPromptInput = {
        instructions,
        beatType,
        projectTitle: ctx.projectTitle,
        sceneTitle: ctx.sceneTitle,
        sceneTextSoFar: ctx.sceneTextSoFar,
        povName: ctx.povName,
        pendingBeatsSection,
        lang: ctx.lang,
        codexSummaries: ctx.codexSummaries,
        customInstruction: useSettingsStore
          .getState()
          .get("aiPrompt.custom.beat", ""),
      };
      const sourceKey = documentKey ?? documentKeyForEditor("scene", sceneId);
      const messages = buildBeatMessages(promptInput);
      addInlineAiBodySources(messages[0], bodySources);
      // 指示・予定ビートで今の名前を出した言及は、送信の直前に見せてよいままかを確かめる。
      const namedIds = [
        ...new Set([
          ...(ctx.codexSources?.mentionIds ?? []),
          ...pendingNamedMentionIds,
        ]),
      ];
      if (namedIds.length > 0)
        setInlineAiCodexSources(messages[0], {
          summaries: ctx.codexSources?.summaries ?? new Map<string, string>(),
          released: ctx.codexSources?.released,
          mentionIds: namedIds,
          projectId: auditAuthority.projectId,
          sceneId,
        });
      bindInlineAiPrompt(messages, sourceKey);

      if (!current() || isInlineAiPhaseBodyBlocked(documentKey)) return;
      assertAiOperationAuthorityCurrent(
        auditAuthority,
        useTreeStore.getState().projectId,
      );
      endStream = beginBeatStream(editor);

      const beatModel = ctx.beatModel;
      const resolvedModel = beatModel || null;
      // マルチプロバイダ: beat がモデルを持つときは provider / variant / endpoint も
      // 一緒に送る(別プロバイダのモデルがアクティブプロバイダの API へ誤送出される
      // のを防ぐ)。継承(model=null)時は options 自体を渡さず backend 既定に委ねる。
      const inlineAiOptions = resolvedModel
        ? {
            model: resolvedModel,
            apiVariant: ctx.beatModelVariant,
            provider: ctx.beatModelProvider,
            endpointId: ctx.beatModelEndpointId,
          }
        : undefined;

      const traceId = auditAuthority.operationId;
      // One timestamp for the whole generation so streamed chunks share an
      // identical authorship mark and merge into a single span (not one per chunk).
      const generatedAt = new Date().toISOString();
      setState({ status: "generating", error: null });
      const cleanup = await sendInlineAiStream(
        messages,
        {
          ...aiAuditContextForOperation(auditAuthority, "beat_generation"),
          pathId: "beat_generation",
        },
        {
          onDispatch: () => {
            // 送信が決まるまで本文を変えず、確認後の手直しも上書きしない。
            if (!current() || (regenerate && linkedBlock() !== original))
              return false;
            if (original && !replaceBeatBlock(editor, beatId, sceneId))
              return false;
            return !!ensureGeneratedBlock(editor, beatId) && current();
          },
          onTextDelta: (delta) => {
            if (!isActive()) return;
            // appendBeatChunk re-locates the block by beatId on every call,
            // so upstream edits don't drift the insertion point. If the block
            // (or its beat) has been deleted mid-stream, it returns false and
            // we stop applying further chunks.
            try {
              const ok = appendBeatChunk(editor, beatId, delta, {
                model: resolvedModel ?? DEFAULT_MODEL,
                traceId,
                timestamp: generatedAt,
              });
              if (!ok) {
                reportError(
                  hasStagedProsePreview(editor) ||
                    isEditorBusyWithInlineAi(editor)
                    ? i18next.t("inlineAi.pendingBlocked")
                    : "Beat was removed during generation",
                );
              }
            } catch (error) {
              reportError(
                error instanceof Error ? error.message : String(error),
                error,
              );
            }
          },
          onDone: (info) => {
            if (!isActive()) return;
            release();
            setState(INITIAL_STATE);
            // N4: Beat 生成の usage を台帳に記録する。
            void recordAiUsage({
              projectId: auditAuthority.projectId,
              surface: "beat",
              model: resolvedModel ?? DEFAULT_MODEL,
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
                model: resolvedModel ?? DEFAULT_MODEL,
                traceId,
                promptFull: serializePromptMessages(messages),
              }),
            ).catch((err: unknown) => {
              console.warn("beat generation log failed", err);
            });
            runRoleInference(
              editor,
              beatId,
              sceneId,
              ctx.lang,
              auditAuthority,
              sourceKey,
              messages[0],
              () =>
                generation === roleGeneration.current &&
                (isDocumentCurrent?.(documentKey) ?? true),
            ).catch((err) => {
              console.warn("role inference failed", err);
            });
          },
          onError: reportError,
        },
        inlineAiOptions,
      );
      if (!isActive()) {
        cleanup();
        return;
      }
      streamCleanup = cleanup;
    } catch (err) {
      reportError(err instanceof Error ? err.message : String(err), err);
    } finally {
      if (!streamCleanup) release();
    }
  }

  const reset = useCallback(() => {
    releaseCleanup();
    setState(INITIAL_STATE);
  }, [releaseCleanup]);

  return {
    state,
    generate,
    reset,
  };
}
