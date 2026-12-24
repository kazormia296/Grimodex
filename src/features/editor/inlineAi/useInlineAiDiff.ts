import { useEffect, useCallback, useLayoutEffect, useRef } from "react";
import type { Editor } from "@tiptap/core";
import i18next from "i18next";
import { toast } from "sonner";
import {
  canScheduleQuiescenceMutation,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { externalDocumentStateKey } from "@/features/concurrency/externalWriteStore";
import type { AutoSave } from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { isBeatStreaming } from "../beat/insertBeatStream";
import { BEAT_STREAM_META } from "../GeneratedProseBlockNode";
import { isGridBeatPending } from "../beat/gridBeatMutationQueue";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { useInlineAiStore } from "./inlineAiStore";
import {
  inlineAiDiffKey,
  createInlineAIDiffPlugin,
} from "./InlineAIDiffPlugin";
import { generateInlineAi } from "./inlineAiApi";
import { inheritInlineAiBodySources } from "./inlineAiBodySources";
import {
  assertInlineAiNoteCanSend,
  assertInlineAiPhaseBodyCanSend,
  InlineAiPhaseBodyBlockedError,
  isAiVisibilityUnconfirmed,
} from "./inlineAiPhaseBody";
import type { InlineAiCommand, InlineAiContext } from "./inlineAiTypes";
import { useTreeStore } from "@/features/tree/treeStore";
import { getProject } from "@/features/project/api";
import { insertGenerationLog } from "@/features/attribution/generationLogApi";
import {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import {
  blockIfUnlicensed,
  isWriteRestrictedByLicense,
} from "@/features/license/gate";
import type { GroupIndex } from "@/features/editor/tabStore";
import { META_SKIP } from "@/features/editor/TrashBinCapturePlugin";
import type { DocumentKey } from "../document/documentKey";
import {
  areSplitInlineAiDocumentsEqual,
  isSplitInlineAiSnapshotCurrent,
  needsSplitInlineAiPreparation,
  notifySplitInlineAiFailure,
  prepareSplitInlineAi,
} from "./prepareSplitInlineAi";
import {
  captureEditorSendSnapshot,
  isEditorSendSnapshotCurrent,
  requestInlineAiAttention,
  type EditorSendSnapshot,
} from "./sendWhenFresh";

const DEFAULT_MODEL = "claude-sonnet-4-6";

import {
  clearStagedProsePreview,
  dispatchStagedProsePreview,
  getStagedProsePreview,
  STAGED_PROSE_PREVIEW,
  writeInlineAiAcceptance,
} from "./stagedProsePreview";
import { dispatchAsOneUndoStep } from "./dispatchAsOneUndoStep";
import { settleReorderForInlineAi } from "../reorder/ReorderInteractionExtension";
import { sameDocumentEditors } from "./editorDocumentRegistry";
import { isReorderActiveInSameDocument } from "./sameDocumentReorder";
import {
  markDriftedInlineAiText,
  notifyInlineAiDrift,
  rangeHoldsText,
  stopInlineAiAfterDrift,
} from "./inlineAiDrift";
import {
  type GeneratedInsertCursor,
  insertGeneratedChunk,
  startGeneratedInsertCursor,
} from "./generatedInsertCursor";

const SAVE_TIMEOUT_MS = 10_000;
type InlineAiRebuild = {
  projectId: string | null;
  build: (first: InlineAiContext) => Promise<InlineAiContext>;
};
type SplitPriority = {
  waiting(): boolean;
  shown(): boolean;
  release(
    reason: "save-failed" | "scope-changed" | "suppressed" | "expired",
  ): void;
};
export type PrepareInlineAiSave = (
  canSave: () => boolean,
) => ReturnType<AutoSave["prepare"]>;

export interface ProvidedTextOptions {
  mode: "insert" | "replace";
  stagingId?: string;
  originalRange?: { from: number; to: number };
  insertPos?: number;
  appendAtEnd?: boolean;
  model?: string;
  isCurrent?: () => boolean;
  captureStagedBase?: (sessionId: string) => boolean;
}

export interface InlineAiProjectionAuthority {
  keyRef: { current: string };
  readyRef: { current: boolean };
  writableRef?: { current: boolean };
  documentKeyRef?: { current: DocumentKey | null };
}

function gridBlocks(projection?: InlineAiProjectionAuthority) {
  const key = projection?.documentKeyRef?.current;
  if (key?.kind !== "tree" || !isGridBeatPending(key.id)) return false;
  const node = useTreeStore.getState().nodes.find((n) => n.id === key.id);
  if (node?.nodeType === "note") return false;
  toast.info(i18next.t("inlineAi.gridBeatPending"));
  return true;
}

function isProjectionCurrent(
  projection: InlineAiProjectionAuthority | undefined,
  projectionKey: string | null,
): boolean {
  return (
    projection == null ||
    (projection.readyRef.current && projection.keyRef.current === projectionKey)
  );
}

function isProjectionWritable(
  projection: InlineAiProjectionAuthority | undefined,
): boolean {
  return projection?.writableRef?.current ?? true;
}

function isSessionOwnedByEditor(
  editor: Editor,
  projection: InlineAiProjectionAuthority | undefined,
  projectionKey: string | null,
): boolean {
  const state = useInlineAiStore.getState();
  // activeEditor=null is the legacy single-editor contract. Once a caller
  // supplies a projection authority, a session must also carry that exact key.
  const editorMatches =
    state.activeEditor === editor ||
    (projection == null && state.activeEditor === null);
  return (
    editorMatches &&
    state.projectionKey === projectionKey &&
    isProjectionCurrent(projection, projectionKey)
  );
}

/** Rolls back the session shown in `editor`, if one is in progress there. */
export function rollbackActiveInlineAi(
  editor: Editor | null,
  projection: InlineAiProjectionAuthority | undefined,
  leaving: boolean,
): void {
  const ai = useInlineAiStore.getState();
  if (ai.activeEditor === editor && ai.status !== "idle") {
    rollbackInlineAiSession(editor, projection, ai.sessionId, { leaving });
  }
}

/**
 * Remove an unaccepted preview only when the session still owns the editor.
 * If the projection has already changed, the old absolute range is no longer
 * meaningful and must not be applied to the new document; the canonical load
 * will replace that document instead. `inlineAiRollback` is consumed by the
 * editor update policy so cleanup never becomes a persisted body edit.
 *
 * When the range no longer holds the generated text, nothing is deleted and the
 * remaining text is marked instead. `options.leaving` (the pane is going away)
 * suppresses the notice.
 */
export function rollbackInlineAiSession(
  editor: Editor | null,
  projection: InlineAiProjectionAuthority | undefined,
  expectedSessionId?: string | null,
  options?: { leaving?: boolean; traceId?: string | null },
): boolean {
  if (!editor) return false;
  const state = useInlineAiStore.getState();
  const editorMatches =
    state.activeEditor === editor ||
    (projection == null && state.activeEditor === null);
  if (!editorMatches) return false;
  if (expectedSessionId != null && state.sessionId !== expectedSessionId) {
    return false;
  }

  const generatedRange = state.generatedRange;
  const drifted =
    generatedRange != null &&
    generatedRange.from < generatedRange.to &&
    !editor.isDestroyed &&
    isEditorViewReady(editor) &&
    !rangeHoldsText(editor, generatedRange, state.generatedText);
  const canDeletePreview =
    generatedRange != null &&
    generatedRange.from < generatedRange.to &&
    !drifted &&
    !editor.isDestroyed &&
    isEditorViewReady(editor) &&
    isProjectionCurrent(projection, state.projectionKey) &&
    generatedRange.to <= editor.state.doc.content.size;

  const staged = getStagedProsePreview(editor, state.sessionId);
  clearStagedProsePreview(editor, state.sessionId);
  state.reset();
  if (editor.isDestroyed || !isEditorViewReady(editor)) return true;

  try {
    const transaction = editor.state.tr
      .setMeta("inlineAiDiffUpdate", true)
      .setMeta("inlineAiRollback", true)
      .setMeta("preventUpdate", true)
      .setMeta("addToHistory", false);
    let restoredStaged = false;
    if (staged) {
      transaction.setMeta(STAGED_PROSE_PREVIEW, true);
      if (isProjectionCurrent(projection, state.projectionKey)) {
        if (transaction.doc.eq(staged.doc)) {
          for (const step of staged.inverse) transaction.step(step);
          transaction.setMeta(BEAT_STREAM_META, true);
          restoredStaged = true;
        } else if (canDeletePreview) {
          transaction.setMeta(BEAT_STREAM_META, true);
          transaction.delete(generatedRange.from, generatedRange.to);
        }
      }
    } else if (canDeletePreview) {
      transaction.setMeta(BEAT_STREAM_META, true);
      transaction.delete(generatedRange!.from, generatedRange!.to);
    }
    // A drifted range is never deleted, so this transaction has no steps yet and
    // the marks below are positioned on the current document. They ride in the
    // same transaction as `preventUpdate`, which the projection guard admits
    // even while writes are restricted.
    let marked = false;
    if (
      drifted &&
      !restoredStaged &&
      !transaction.docChanged &&
      generatedRange &&
      isProjectionCurrent(projection, state.projectionKey)
    ) {
      marked = markDriftedInlineAiText(transaction, {
        generatedText: state.generatedText,
        staleRange: generatedRange,
        model: state.model ?? DEFAULT_MODEL,
        traceId: options?.traceId ?? null,
      });
    }
    editor.view.dispatch(transaction);
    // 印を付けられた時だけ知らせる。印を付けずに「止めた」と知らせない。
    if (marked && !options?.leaving) {
      notifyInlineAiDrift(state.mode);
    }
  } catch {
    // The editor may be destroyed between the readiness check and dispatch.
    // The store reset is still the safe outcome; never rethrow during cleanup.
  }
  return true;
}

/**
 * Manages the full Inline AI lifecycle:
 * - Plugin registration
 * - Streaming text generation + chunk insertion (history-less)
 * - Accept / Reject / Retry / Abort
 */
export function useInlineAiDiff(
  editor: Editor | null,
  activeEditorGroup: GroupIndex | null = null,
  projection?: InlineAiProjectionAuthority,
  splitSceneKey?: DocumentKey | null,
  prepareSave?: PrepareInlineAiSave,
) {
  const prepareRef = useRef<
    | (PrepareInlineAiSave & {
        acquireSplit?: (
          stop: (expired: boolean) => void,
        ) => SplitPriority | "deferred" | undefined;
      })
    | undefined
  >(prepareSave);
  const pendingStart = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    prepareRef.current = prepareSave;
  }, [prepareSave]);
  // 同じ編集器で投影が往復しても、離れた時点で旧要求を失効させる。
  const renderedKey =
    projection?.readyRef.current && isProjectionWritable(projection)
      ? projection.keyRef.current
      : null;
  useLayoutEffect(
    () => () => pendingStart.current?.(),
    [editor, projection, renderedKey, splitSceneKey],
  );
  const lastCallRef = useRef<{
    command: InlineAiCommand;
    context: InlineAiContext;
    traceId: string;
    sceneNodeId: string | null;
    ownerEditor: Editor;
    projectionKey: string | null;
    sessionId: string;
    from: number;
    to: number;
    /** 生成時の範囲の文。context.selectedText は AI に渡す文字なので別に控える。 */
    rangeText: string;
    splitSnapshot?: EditorSendSnapshot;
    rebuild?: InlineAiRebuild;
    /** Full prompt sent to the model, captured on a successful generation so
     * the process-disclosure export can show it. Set after generateInlineAi
     * resolves; absent on abort/error. */
    promptText?: string;
  } | null>(null);

  // context の準備中に離脱したら、TipTap の破棄を待たずに旧要求を止める。
  const currentEditor = useRef<Editor | null>(null);
  useLayoutEffect(() => {
    currentEditor.current = editor;
    return () => {
      currentEditor.current = null;
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || !isEditorViewReady(editor)) return;
    const existing = editor.view.state.plugins.find(
      (p) => p.spec.key === inlineAiDiffKey,
    );
    if (!existing) {
      editor.registerPlugin(createInlineAIDiffPlugin(editor));
    }
    return () => {
      editor.unregisterPlugin(inlineAiDiffKey);
    };
  }, [editor]);

  const dispatchDiffUpdate = useCallback((ed: Editor) => {
    const { tr } = ed.state;
    tr.setMeta("inlineAiDiffUpdate", true);
    ed.view.dispatch(tr);
  }, []);

  /**
   * 生成中のチャンクを履歴に残さない形で挿入する。
   * `addToHistory:false` によって Undo スタックを汚染せず、Accept 時の
   * 1トランザクションのみが Undo 1 ステップになる。
   *
   * 戻り値は次の字を入れる位置と、生成文の範囲の終わり。段落の外（文書の末尾など）から
   * 入った時は段落を作り、範囲の終わりはその閉じの後ろになる。
   */
  const insertChunkHistoryLess = useCallback(
    (
      ed: Editor,
      cursor: GeneratedInsertCursor,
      chunk: string,
    ): GeneratedInsertCursor => {
      const { tr } = ed.state;
      const next = insertGeneratedChunk(
        tr,
        cursor,
        chunk,
        ed.state.schema.nodes["paragraph"]!,
      );
      tr.setMeta("addToHistory", false);
      tr.setMeta("inlineAiInsert", true);
      tr.setMeta("programmaticInsert", true);
      ed.view.dispatch(tr);
      return next;
    },
    [],
  );

  const rollback = useCallback(
    (expectedSessionId?: string | null) =>
      rollbackInlineAiSession(editor, projection, expectedSessionId, {
        traceId: lastCallRef.current?.traceId ?? null,
      }),
    [editor, projection],
  );

  const generate = useCallback(
    async (
      command: InlineAiCommand,
      context: InlineAiContext,
      retrySnapshot?: EditorSendSnapshot,
      rebuild?: InlineAiRebuild,
      target?: { from: number; to: number; text: string },
    ) => {
      if (!editor || editor.isDestroyed || currentEditor.current !== editor)
        return;
      // Defense: bodyWrite がポリシーで OFF なら本文生成を弾く。UI の hide とは
      // 独立した実アクションのゲートで、slash / palette からの直接発火経路を
      // 塞ぐ。store 変異 (startGeneration) より前に判定する。
      if (blockIfPolicyOff("bodyWrite")) return;
      if (blockIfUnlicensed()) return;
      if (gridBlocks(projection)) return;
      // Beat の生成が同じ画面へ書いている間は始めない（書き込み先の位置が動く）。
      if (isBeatStreaming(editor)) {
        toast.info(i18next.t("inlineAi.beatGeneratingBlocked"));
        return;
      }
      if (
        (projection && !projection.readyRef.current) ||
        !isProjectionWritable(projection)
      ) {
        return;
      }
      const splitKey = needsSplitInlineAiPreparation(editor, splitSceneKey)
        ? splitSceneKey
        : null;
      const existingState = useInlineAiStore.getState();
      if (existingState.status !== "idle") {
        existingState.requestAttention();
        if (splitKey) notifySplitInlineAiFailure("busy");
        return;
      }
      // 並べ替えの途中（Alt+Shift・ドラッグ）は、今の順で確定してから生成を始める。
      // 確定できなければ生成は始めない。分割では同じ本文の相手の画面も今の順で確定する。
      // 相手の並べ替えが途中のままだと、生成の後でその画面の Undo が効かなくなる。
      if (
        !sameDocumentEditors(editor).every((ed) => settleReorderForInlineAi(ed))
      )
        return;
      const projectionKey = projection?.keyRef.current ?? null;
      const documentKey = projection?.documentKeyRef?.current;
      const sessionId = crypto.randomUUID();
      const traceId = crypto.randomUUID();
      const sceneNodeId =
        splitKey?.id ?? (useTreeStore.getState().activeSceneId || null);
      const inputSnapshot = splitKey
        ? captureEditorSendSnapshot(editor)
        : undefined;
      const splitSnapshot = splitKey
        ? (retrySnapshot ?? inputSnapshot)
        : undefined;
      const { from, to } = target ?? splitSnapshot ?? editor.state.selection;
      if (
        target &&
        (from < 0 ||
          from >= to ||
          to > editor.state.doc.content.size ||
          editor.state.doc.textBetween(from, to) !== target.text)
      ) {
        notifySplitInlineAiFailure("changed");
        return;
      }
      const isReplace = command.mode === "replace" && from !== to;
      const originalText = isReplace
        ? (splitSnapshot?.doc ?? editor.state.doc).textBetween(from, to)
        : "";
      const originalRange = isReplace ? { from, to } : null;
      const insertPos = isReplace ? null : from;

      const abortController = new AbortController();
      let gridBusy = false;
      const start = () => {
        if (splitKey) gridBusy = gridBlocks(projection);
        if (gridBusy) return false;
        // 分割の準備や保存を待つ間に並べ替えが始まっていれば、この生成は始めない。
        if (isReorderActiveInSameDocument(editor)) return false;
        lastCallRef.current = {
          command,
          context,
          traceId,
          sceneNodeId,
          ownerEditor: editor,
          projectionKey,
          sessionId,
          from,
          to,
          splitSnapshot: splitSnapshot && { ...splitSnapshot, from, to },
          rebuild,
          rangeText: isReplace ? editor.state.doc.textBetween(from, to) : "",
        };
        return useInlineAiStore.getState().startGeneration({
          commandId: command.id,
          mode: isReplace ? "replace" : "insert",
          originalRange,
          originalText,
          insertPos,
          abortController,
          activeEditor: editor,
          activeEditorGroup,
          projectionKey,
          sessionId,
        });
      };
      if (splitKey && inputSnapshot) {
        if (pendingStart.current) return;
        let hold: SplitPriority | undefined;
        let waited = false;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = (expired = false) => {
          if (cancelled) return;
          cancelled = true;
          clearTimeout(timer);
          if (pendingStart.current === stop) pendingStart.current = null;
          if (expired) toast.error(i18next.t("inlineAi.saveNotConfirmed"));
        };
        const failure = await prepareSplitInlineAi(
          editor,
          splitKey,
          () =>
            !cancelled &&
            currentEditor.current === editor &&
            projection?.documentKeyRef?.current === documentKey &&
            isProjectionCurrent(projection, projectionKey) &&
            isProjectionWritable(projection),
          () =>
            isSplitInlineAiSnapshotCurrent(editor, inputSnapshot) &&
            (!retrySnapshot ||
              areSplitInlineAiDocumentsEqual(
                editor.state.doc,
                retrySnapshot.doc,
              )) &&
            !isAiFeatureBlockedByPolicy("bodyWrite") &&
            !isWriteRestrictedByLicense(),
          // 保持中は通常生成を始めず、取消通知を受けたペインに表示を任せる。
          () =>
            hold?.waiting() ? "deferred" : !isBeatStreaming(editor) && start(),
          () => {
            if (hold) return true;
            const priority = prepareRef.current?.acquireSplit?.(stop);
            if (priority) {
              waited = true;
              pendingStart.current = stop;
              timer ??= setTimeout(() => {
                stop(true);
                hold?.release("expired");
              }, SAVE_TIMEOUT_MS);
            }
            if (priority === "deferred") return priority;
            hold = priority;
            return true;
          },
          () => {
            waited = false;
          },
        );
        if (cancelled) return hold?.release("scope-changed");
        stop();
        if (gridBusy) return;
        if (failure) {
          hold?.release(
            failure === "save"
              ? "save-failed"
              : failure === "changed"
                ? "scope-changed"
                : "suppressed",
          );
          // 再提示が保存の応答に先行すると、その差分自体が入力変更に見える。
          if (!waited || (failure === "changed" && !hold?.shown()))
            notifySplitInlineAiFailure(failure);
          return;
        }
        if (useInlineAiStore.getState().sessionId !== sessionId) return;
      } else if (prepareRef.current) {
        if (pendingStart.current) return;
        const snapshot = captureEditorSendSnapshot(editor);
        const canSave = () =>
          currentEditor.current === editor &&
          !editor.isDestroyed &&
          isProjectionCurrent(projection, projectionKey) &&
          isProjectionWritable(projection) &&
          useInlineAiStore.getState().status === "idle" &&
          !isEditorComposing(editor);
        const current = () =>
          canSave() &&
          projection?.documentKeyRef?.current === documentKey &&
          canScheduleQuiescenceMutation() &&
          (!documentKey ||
            !hasExternalEditConflictForStateKey(
              externalDocumentStateKey(documentKey),
            )) &&
          isSplitInlineAiSnapshotCurrent(editor, snapshot);
        const startIfFresh = () =>
          isSplitInlineAiSnapshotCurrent(editor, snapshot) &&
          !gridBlocks(projection) &&
          !needsSplitInlineAiPreparation(editor, splitSceneKey) &&
          !isBeatStreaming(editor) &&
          !isAiFeatureBlockedByPolicy("bodyWrite") &&
          !isWriteRestrictedByLicense() &&
          start();
        const deadline = Date.now() + SAVE_TIMEOUT_MS;
        const started = await new Promise<boolean>((resolve) => {
          let settled = false;
          let saving = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const leave = () => finish(false);
          // 押した後に本文・選択だけが変わって降りるときは、取りやめを見せる（sendWhenFresh
          // の onAbandon と同じ慣例）。ほかの理由で降りるときは従来どおり黙って降りる。
          const abandon = () => {
            leave();
            if (canSave() && !isSplitInlineAiSnapshotCurrent(editor, snapshot))
              requestInlineAiAttention();
          };
          const unsubscribe = useInlineAiStore.subscribe((state) => {
            if (state.status !== "idle") leave();
          });
          const unsubscribeLease = subscribeQuiescenceLease(() => {
            if (!canScheduleQuiescenceMutation()) leave();
          });
          pendingStart.current = leave;
          function finish(done: boolean) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubscribe();
            unsubscribeLease();
            pendingStart.current = null;
            resolve(done && startIfFresh());
          }
          function expired() {
            if (Date.now() < deadline) return false;
            leave();
            toast.error(i18next.t("inlineAi.saveNotConfirmed"));
            return true;
          }
          function prepared(
            result: Awaited<ReturnType<PrepareInlineAiSave>>,
            press = false,
          ) {
            saving = false;
            if (settled) return;
            if (!current()) return abandon();
            if (expired() || result === "deferred") return;
            // 押した時点で同期に "failed" なら、前の保存の失敗が残っている。その失敗の
            // 通知は出し済みで今は見えないので、開始しなかった理由を一度だけ伝える。
            // 待つ途中に届いた "failed" は保存側が通知済みなので、ここでは重ねない。
            if (press && result === "failed")
              toast.error(i18next.t("inlineAi.saveNotConfirmed"));
            finish(result === "done");
          }
          // 保存中も離脱と期限だけは監視し、同じ Promise を取り直さない。
          // press は押した直後の最初の確認（同期の結果の扱いを変える）。
          function check(press = false) {
            const prepare = prepareRef.current;
            if (
              !prepare ||
              !current() ||
              (documentKey && isGridBeatPending(documentKey.id))
            )
              return abandon();
            if (expired()) return;
            if (!saving) {
              const result = prepare(canSave);
              if (typeof result === "string") prepared(result, press);
              else {
                saving = true;
                void result.then(prepared, leave);
              }
            }
            if (!settled)
              timer = setTimeout(check, Math.min(50, deadline - Date.now()));
          }
          check(true);
        });
        if (!started || useInlineAiStore.getState().sessionId !== sessionId)
          return;
      } else if (!start()) {
        return;
      }
      try {
        // 置換モードでは元テキストを残したまま選択末尾の直後に生成テキストを
        // 挿入していく。こうすることで設計書1089-1100 の「元=赤取消 / 新=緑」
        // 同時表示が可能になる。Accept 時に元テキストを一括削除＋authorship
        // 付与を1トランザクションで行い、Undo は1ステップで戻せる。
        // 挿入モードでは従来通り選択位置（= 選択なしなら caret 位置）に挿入。
        const insertedFrom = isReplace ? (originalRange?.to ?? from) : from;
        let cursor = startGeneratedInsertCursor(insertedFrom);

        let project;
        try {
          project = await getProject(useTreeStore.getState().projectId);
        } catch {
          // ignore
        }
        const lang = project?.language ?? "ja";
        if (documentKey?.kind === "tree") {
          await assertInlineAiNoteCanSend(documentKey.id);
        }
        const state = useInlineAiStore.getState();
        if (
          state.sessionId !== sessionId ||
          state.activeEditor !== editor ||
          abortController.signal.aborted ||
          state.status !== "generating"
        )
          return;
        if (
          currentEditor.current !== editor ||
          editor.isDestroyed ||
          projection?.documentKeyRef?.current !== documentKey ||
          !isSessionOwnedByEditor(editor, projection, projectionKey) ||
          !isProjectionWritable(projection)
        ) {
          rollback(sessionId);
          return;
        }
        assertInlineAiPhaseBodyCanSend(documentKey);
        const result = await generateInlineAi(
          command,
          context,
          (chunk) => {
            // Abort 後に遅れて届いた chunk を受け取って挿入してしまう race を
            // 防ぐ。store の status が generating 以外になっていれば破棄する。
            const state = useInlineAiStore.getState();
            if (
              state.status !== "generating" ||
              state.activeEditor !== editor ||
              state.projectionKey !== projectionKey ||
              state.sessionId !== sessionId ||
              !isProjectionCurrent(projection, projectionKey) ||
              !isProjectionWritable(projection)
            ) {
              abortController.abort();
              if (
                state.activeEditor === editor &&
                state.projectionKey === projectionKey &&
                state.sessionId === sessionId
              ) {
                rollback(sessionId);
              }
              return;
            }
            useInlineAiStore.getState().appendChunk(chunk);
            cursor = insertChunkHistoryLess(editor, cursor, chunk);
            useInlineAiStore
              .getState()
              .setGeneratedRange({ from: insertedFrom, to: cursor.rangeEnd });
          },
          abortController.signal,
          lang,
          documentKey,
        );

        // 成功した生成の実送信プロンプトを捕捉する (accept 時の generation log
        // に promptFull として載せる)。後発の generate が lastCallRef を差し替え
        // ていれば書かない。
        if (lastCallRef.current?.traceId === traceId) {
          lastCallRef.current.promptText = result.promptText;
        }

        const stateAfterGeneration = useInlineAiStore.getState();
        if (
          stateAfterGeneration.activeEditor !== editor ||
          stateAfterGeneration.projectionKey !== projectionKey ||
          stateAfterGeneration.sessionId !== sessionId ||
          !isProjectionCurrent(projection, projectionKey) ||
          !isProjectionWritable(projection)
        ) {
          abortController.abort();
          if (
            stateAfterGeneration.activeEditor === editor &&
            stateAfterGeneration.projectionKey === projectionKey &&
            stateAfterGeneration.sessionId === sessionId
          ) {
            rollback(sessionId);
          }
          return;
        }

        // Toolbar からの早押し abort が先に店じまいを終えているケースは
        // ここで再遷移させない（reset 後だった場合に idle → diffShown と
        // 戻してしまうのを防ぐ）。
        if (useInlineAiStore.getState().status === "generating") {
          useInlineAiStore.getState().setGeneratedRange({
            from: insertedFrom,
            to: cursor.rangeEnd,
          });
          if (result.stopReason === "stopped") {
            useInlineAiStore.getState().abortGeneration(result.model);
          } else {
            useInlineAiStore.getState().finishGeneration(result.model);
          }
          dispatchDiffUpdate(editor);
        }
      } catch (err) {
        if (err instanceof InlineAiPhaseBodyBlockedError) {
          if (abortController.signal.aborted) return;
          if (lastCallRef.current?.sessionId === sessionId)
            lastCallRef.current = null;
          rollback(sessionId);
          return;
        }
        // AbortController.abort() 起因のキャンセルは generateInlineAi 内部で
        // onDone("stopped") に化けるため、ここには来ない想定。通信エラー等のみ。
        const stateAfterError = useInlineAiStore.getState();
        if (
          stateAfterError.activeEditor !== editor ||
          stateAfterError.projectionKey !== projectionKey ||
          stateAfterError.sessionId !== sessionId ||
          !isProjectionCurrent(projection, projectionKey)
        ) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : i18next.t("inlineAi.generateFailed");
        if (!isProjectionWritable(projection)) {
          rollback(sessionId);
        } else {
          useInlineAiStore
            .getState()
            .setError(
              msg,
              isAiVisibilityUnconfirmed(err)
                ? "ai-visibility-unconfirmed"
                : null,
            );
        }
      }
    },
    [
      activeEditorGroup,
      editor,
      dispatchDiffUpdate,
      insertChunkHistoryLess,
      projection,
      rollback,
      splitSceneKey,
    ],
  );

  const accept = useCallback(() => {
    if (!editor) return;
    const state = useInlineAiStore.getState();
    const projectionKey = projection?.keyRef.current ?? null;
    if (
      !isSessionOwnedByEditor(editor, projection, projectionKey) ||
      !isProjectionWritable(projection)
    ) {
      rollback(state.sessionId);
      return;
    }
    const { generatedRange, originalRange, mode, model, generatedText } = state;
    const authorshipType = editor.schema.marks["authorship"];
    const lastCall =
      lastCallRef.current?.ownerEditor === editor &&
      lastCallRef.current.projectionKey === projectionKey &&
      lastCallRef.current.sessionId === state.sessionId
        ? lastCallRef.current
        : null;
    const traceId = lastCall?.traceId ?? null;
    const resolvedModel = model ?? DEFAULT_MODEL;

    // 先に store を idle に戻す。これによって後続の実編集トランザクションが
    // filterTransaction を素通りし、通常の onUpdate 経路に乗ってオートセーブが
    // 再開する。装飾（diff-add/diff-remove）も status=idle で消える。
    useInlineAiStore.getState().reset();
    dispatchDiffUpdate(editor);

    if (generatedRange) {
      const replaceRange = mode === "replace" ? originalRange : null;
      if (
        replaceRange ||
        (authorshipType && generatedRange.from < generatedRange.to)
      ) {
        editor.commands.focus();
        const { from, to } = generatedRange;
        // 範囲の文字が生成した文と違う時（別の書き込みで範囲が動いた、段落が作られた
        // など）は、何も消さず、生成した文を探せた時だけ印を付けて閉じる。
        if (rangeHoldsText(editor, generatedRange, generatedText)) {
          const acceptance = editor.state.tr;
          writeInlineAiAcceptance(
            acceptance,
            { generatedRange, originalRange: replaceRange },
            resolvedModel,
            traceId,
          );
          dispatchAsOneUndoStep(
            editor,
            editor.state.tr.delete(from, to),
            acceptance,
          );
        } else {
          stopInlineAiAfterDrift(editor, {
            mode,
            generatedText,
            model: resolvedModel,
            traceId,
            staleRange: generatedRange,
          });
        }
      }

      // generatedRange が無い時は mark が付かないので孤児ログを生まないよう
      // 同条件で gate する。
      if (lastCall && traceId && generatedRange) {
        void Promise.resolve(
          insertGenerationLog({
            kind: "inline-ai",
            commandId: lastCall.command.id,
            instruction: lastCall.context.arg ?? null,
            sceneNodeId: lastCall.sceneNodeId,
            model: resolvedModel,
            traceId,
            promptFull: lastCall.promptText ?? null,
          }),
        ).catch((err: unknown) => {
          console.warn("inline AI generation log failed", err);
        });
      }
    }
  }, [editor, dispatchDiffUpdate, projection, rollback]);

  const reject = useCallback(() => {
    if (!editor) return;
    const state = useInlineAiStore.getState();
    const projectionKey = projection?.keyRef.current ?? null;
    if (!isSessionOwnedByEditor(editor, projection, projectionKey)) {
      rollback(state.sessionId);
      return;
    }
    if (getStagedProsePreview(editor, state.sessionId)) {
      rollback(state.sessionId);
      editor.commands.focus();
      return;
    }
    const { generatedRange, generatedText, mode, model } = state;
    const lastCall = lastCallRef.current;
    const traceId =
      lastCall?.ownerEditor === editor &&
      lastCall.projectionKey === projectionKey &&
      lastCall.sessionId === state.sessionId
        ? lastCall.traceId
        : null;

    // accept と同じく、先に idle に戻してから削除トランザクションを発行する。
    useInlineAiStore.getState().reset();
    dispatchDiffUpdate(editor);

    if (generatedRange) {
      const { from, to } = generatedRange;
      if (from < to && !rangeHoldsText(editor, generatedRange, generatedText)) {
        stopInlineAiAfterDrift(editor, {
          mode,
          generatedText,
          model: model ?? DEFAULT_MODEL,
          traceId: lastCallRef.current?.traceId ?? null,
          staleRange: generatedRange,
        });
      } else if (from < to) {
        // 履歴から入れ直す文に印を含めるため、削除とは別に履歴の外で付ける。
        const authorship = editor.schema.marks.authorship;
        if (authorship) {
          const mark = authorship.create({
            source: "ai",
            model: model ?? DEFAULT_MODEL,
            traceId,
          });
          const tr = editor.state.tr
            .addMark(from, to, mark)
            .setMeta(BEAT_STREAM_META, true)
            .setMeta("addToHistory", false)
            .setMeta("preventUpdate", true);
          editor.view.dispatch(tr);
        }
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            // Rejecting an inline-AI preview is a programmatic rollback, not
            // a user deletion. Keep it out of Trash Bin capture while
            // preserving normal Delete/Backspace capture for human edits.
            tr.setMeta(META_SKIP, true);
            tr.setMeta(BEAT_STREAM_META, true);
            return true;
          })
          .deleteRange({ from, to })
          .run();
      }
    }
  }, [editor, dispatchDiffUpdate, projection, rollback]);

  /**
   * ストリーミング中 Escape 時に呼ばれる想定。
   * - status === generating → ストリーム中止（受信済みテキストは保持して diffShown）
   * - status === diffShown → reject と同じ挙動
   */
  const rejectOrAbort = useCallback(() => {
    if (!editor) return;
    const state = useInlineAiStore.getState();
    const projectionKey = projection?.keyRef.current ?? null;
    if (!isSessionOwnedByEditor(editor, projection, projectionKey)) {
      rollback(state.sessionId);
      return;
    }
    const status = state.status;
    if (status === "generating") {
      useInlineAiStore.getState().abortGeneration(DEFAULT_MODEL);
      dispatchDiffUpdate(editor);
    } else {
      reject();
    }
  }, [editor, dispatchDiffUpdate, projection, reject, rollback]);

  const retry = useCallback(async () => {
    const lastCall = lastCallRef.current;
    if (!lastCall || !editor) return;
    const projectionKey = projection?.keyRef.current ?? null;
    const state = useInlineAiStore.getState();
    if (
      getStagedProsePreview(editor, state.sessionId) ||
      lastCall.ownerEditor !== editor ||
      lastCall.projectionKey !== projectionKey ||
      state.sessionId !== lastCall.sessionId ||
      !isSessionOwnedByEditor(editor, projection, projectionKey) ||
      state.projectionKey !== projectionKey
    ) {
      return;
    }
    const { rebuild, splitSnapshot } = lastCall;
    let context = lastCall.context;
    const snapshot =
      state.errorKind === "ai-visibility-unconfirmed" && rebuild
        ? captureEditorSendSnapshot(editor)
        : null;
    const isRebuildCurrent = () =>
      !snapshot ||
      (currentEditor.current === editor &&
        !editor.isDestroyed &&
        lastCallRef.current === lastCall &&
        isProjectionWritable(projection) &&
        useTreeStore.getState().projectId === rebuild?.projectId &&
        isEditorSendSnapshotCurrent(editor, snapshot));
    if (snapshot && rebuild) {
      if (useTreeStore.getState().projectId !== rebuild.projectId) return;
      try {
        context = await rebuild.build(lastCall.context);
      } catch (error) {
        debugLog.warn(
          "inline-ai",
          "インライン AI の context の作成または送信に失敗した",
          errorDetail(error),
        );
        requestInlineAiAttention();
        return;
      }
      // 同じエラーを表示している間だけ、却下と次の生成へ進む。
      const current = useInlineAiStore.getState();
      if (
        current.status !== "error" ||
        current.sessionId !== lastCall.sessionId ||
        !isSessionOwnedByEditor(editor, projection, projectionKey)
      ) {
        return;
      }
      const { from, to } = snapshot;
      if (
        !isRebuildCurrent() ||
        from !== lastCall.from ||
        to !== lastCall.to ||
        (lastCall.context.selectedText !== undefined &&
          (from === to || context.selectedText === undefined))
      ) {
        notifySplitInlineAiFailure("changed");
        return;
      }
      inheritInlineAiBodySources(lastCall.context, context);
    }
    const { from, to } = lastCall;
    const target =
      !snapshot && lastCall.command.mode === "replace" && from !== to
        ? { from, to, text: lastCall.rangeText }
        : undefined;
    const checkInsertion = !snapshot && !target;
    const sameRange = (selection: { from: number; to: number }) =>
      selection.from === from && selection.to === to;
    if (checkInsertion) {
      // 却下の後に生成が読む選択を、画面には反映せずに確かめる。
      const { tr } = editor.state;
      const range = state.generatedRange;
      if (
        range &&
        range.from < range.to &&
        rangeHoldsText(editor, range, state.generatedText)
      ) {
        tr.delete(range.from, range.to);
      }
      if (!sameRange(tr.selection)) {
        notifySplitInlineAiFailure("changed");
        return;
      }
    }
    reject();
    let sessionStarted = false;
    const unsubscribe = useInlineAiStore.subscribe((next) => {
      if (next.sessionId !== null) sessionStarted = true;
    });
    const splitRetry = needsSplitInlineAiPreparation(editor, splitSceneKey);
    const retryInput = splitRetry ? captureEditorSendSnapshot(editor) : null;
    setTimeout(() => {
      unsubscribe();
      if (sessionStarted || lastCallRef.current !== lastCall) {
        notifySplitInlineAiFailure("busy");
        return;
      }
      if (
        !isProjectionCurrent(projection, projectionKey) ||
        !isRebuildCurrent() ||
        (retryInput &&
          (editor.isDestroyed ||
            !isSplitInlineAiSnapshotCurrent(editor, retryInput)))
      ) {
        notifySplitInlineAiFailure("changed");
        return;
      }
      const current = useInlineAiStore.getState();
      if (
        current.status !== "idle" ||
        current.activeEditor !== null ||
        current.projectionKey !== null
      ) {
        notifySplitInlineAiFailure("busy");
        return;
      }
      if (
        checkInsertion &&
        (editor.isDestroyed || !sameRange(editor.state.selection))
      ) {
        notifySplitInlineAiFailure("changed");
        return;
      }
      void generate(lastCall.command, context, splitSnapshot, rebuild, target);
    }, 50);
  }, [editor, generate, projection, reject, splitSceneKey]);

  /**
   * Show pre-generated agent/MCP text in the diff UI (no streaming).
   */
  const showProvidedText = useCallback(
    (text: string, opts: ProvidedTextOptions): boolean | Promise<boolean> => {
      if (!editor) return false;
      const fromStaging = opts.stagingId != null;
      if (!fromStaging && gridBlocks(projection)) return false;
      const splitKey = needsSplitInlineAiPreparation(editor, splitSceneKey)
        ? splitSceneKey
        : null;
      // 分割で届いた提案は、始められなくても知らせずに残す。
      const silent = fromStaging && splitKey !== null;
      const allowsWrite = () =>
        !isAiFeatureBlockedByPolicy("bodyWrite") &&
        !isWriteRestrictedByLicense();
      if (
        silent
          ? !allowsWrite()
          : blockIfPolicyOff("bodyWrite") || blockIfUnlicensed()
      ) {
        return false;
      }
      if (
        (projection && !projection.readyRef.current) ||
        !isProjectionWritable(projection) ||
        opts.isCurrent?.() === false
      ) {
        return false;
      }
      const existingState = useInlineAiStore.getState();
      if (existingState.status !== "idle") {
        if (!silent) {
          existingState.requestAttention();
          if (splitKey) notifySplitInlineAiFailure("busy");
        }
        return false;
      }
      const projectionKey = projection?.keyRef.current ?? null;
      const sessionId = crypto.randomUUID();

      const originalRange =
        opts.mode === "replace" ? (opts.originalRange ?? null) : null;
      const initialInsertPos = originalRange
        ? null
        : (opts.insertPos ?? editor.state.selection.from);
      let gridBusy = false;
      const start = () => {
        if (splitKey && !fromStaging) gridBusy = gridBlocks(projection);
        if (gridBusy) return false;
        if (isReorderActiveInSameDocument(editor)) return false;
        const insertPos =
          (silent || opts.captureStagedBase) && !originalRange
            ? opts.appendAtEnd
              ? editor.state.doc.content.size
              : (opts.insertPos ?? editor.state.selection.from)
            : initialInsertPos;
        if (
          originalRange &&
          opts.captureStagedBase &&
          (!Number.isInteger(originalRange.from) ||
            !Number.isInteger(originalRange.to) ||
            originalRange.from < 0 ||
            originalRange.from > originalRange.to ||
            originalRange.to > editor.state.doc.content.size)
        )
          return false;
        if (opts.captureStagedBase?.(sessionId) === false) {
          return false;
        }
        const started = useInlineAiStore.getState().startGeneration({
          commandId: "agent-prose",
          mode: originalRange ? "replace" : "insert",
          originalRange,
          originalText: originalRange
            ? editor.state.doc.textBetween(originalRange.from, originalRange.to)
            : "",
          insertPos,
          abortController: new AbortController(),
          activeEditor: editor,
          activeEditorGroup,
          projectionKey,
          sessionId,
        });
        if (!started) return false;
        if (opts.stagingId) {
          useInlineAiStore.setState({ stagingId: opts.stagingId });
        }

        const insertedFrom =
          originalRange?.to ?? insertPos ?? editor.state.selection.from;
        let insertedTo = insertedFrom;
        if (opts.captureStagedBase) {
          const preview = editor.state.tr
            .setMeta("addToHistory", false)
            .setMeta("inlineAiInsert", true)
            .setMeta("programmaticInsert", true);
          if (text) preview.insertText(text, insertedFrom);
          insertedTo = preview.mapping.map(insertedFrom, 1);
          if (!dispatchStagedProsePreview(editor, sessionId, preview)) {
            useInlineAiStore.getState().reset();
            return false;
          }
        } else if (text) {
          insertedTo = insertChunkHistoryLess(
            editor,
            startGeneratedInsertCursor(insertedFrom),
            text,
          ).rangeEnd;
        }

        useInlineAiStore.getState().setGeneratedRange({
          from: insertedFrom,
          to: insertedTo,
        });
        useInlineAiStore
          .getState()
          .finishGeneration(opts.model ?? DEFAULT_MODEL);
        dispatchDiffUpdate(editor);
        return true;
      };

      if (!splitKey) return start();
      const snapshot = captureEditorSendSnapshot(editor);
      const usesSelection = !originalRange && opts.insertPos == null;
      const from = originalRange?.from ?? initialInsertPos ?? 0;
      const to = originalRange?.to ?? from;
      const validRange = (size: number) =>
        Number.isInteger(from) &&
        Number.isInteger(to) &&
        from >= 0 &&
        from <= to &&
        to <= size;
      const originalText =
        originalRange && validRange(snapshot.doc.content.size)
          ? snapshot.doc.textBetween(from, to)
          : null;
      return prepareSplitInlineAi(
        editor,
        splitKey,
        () =>
          isProjectionCurrent(projection, projectionKey) &&
          isProjectionWritable(projection) &&
          opts.isCurrent?.() !== false,
        () =>
          (fromStaging
            ? // 置換は座標で当てるので、保存の間に本文が変わったら
              // 始めない（同じ語が前に足されると別の箇所を置き換える）。
              !originalRange ||
              (originalText !== null &&
                areSplitInlineAiDocumentsEqual(
                  editor.state.doc,
                  snapshot.doc,
                ) &&
                validRange(editor.state.doc.content.size))
            : (usesSelection
                ? isSplitInlineAiSnapshotCurrent(editor, snapshot)
                : areSplitInlineAiDocumentsEqual(
                    editor.state.doc,
                    snapshot.doc,
                  )) && validRange(snapshot.doc.content.size)) &&
          opts.isCurrent?.() !== false &&
          allowsWrite(),
        start,
      ).then((failure) => {
        if (gridBusy) return false;
        if (failure && !fromStaging) notifySplitInlineAiFailure(failure);
        return failure === null;
      });
    },
    [
      activeEditorGroup,
      editor,
      dispatchDiffUpdate,
      insertChunkHistoryLess,
      projection,
      splitSceneKey,
    ],
  );

  const getActiveStagingId = useCallback(
    () => useInlineAiStore.getState().stagingId,
    [],
  );

  return {
    generate,
    accept,
    reject,
    rejectOrAbort,
    retry,
    showProvidedText,
    rollback,
    getActiveStagingId,
  };
}
