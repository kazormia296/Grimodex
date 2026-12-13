import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import type { PendingProseProposal } from "@/features/agent-writes/proseStagingStore";
import {
  agentAcceptProseStage,
  agentDiscardProseStage,
  loadLatestProposedProse,
} from "@/features/agent-writes/prose";
import {
  isProseDeferred,
  markProseDeferred,
} from "@/features/agent-writes/proseDeferral";
import {
  isAutoAcceptEnabled,
  isAutoApplyUnapplied,
  isHeadlessAppliable,
  isProposalStale,
} from "@/features/agent-writes/autoAcceptGate";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { saveDocument, saveScene } from "@/features/editor/editorSaveRegistry";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  isBeatStreaming,
  subscribeBeatStreamEnd,
} from "../beat/insertBeatStream";
import * as grid from "../beat/gridBeatMutationQueue";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  hasPendingOrFailedAutoSaveForDocument,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { useTabStore, type GroupIndex } from "@/features/editor/tabStore";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { externalDocumentStateKey } from "@/features/concurrency/externalWriteStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  getEditorDocumentKey,
  isSceneDisplayedInBothGroups,
  isSceneDisplayedInGroup,
} from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";
import {
  areSplitInlineAiDocumentsEqual,
  needsSplitInlineAiPreparation,
} from "./prepareSplitInlineAi";
import type { ProvidedTextOptions } from "./useInlineAiDiff";

import {
  applyStagedProse,
  captureStagedProse,
  STAGED_PROSE_UNKNOWN_NOTICE_ID,
  type StagedProsePorts,
} from "./applyStagedProse";

// 最初の見送りから表示・失効まで、effect が替わっても元の置換座標を照合する。
const gridBases = new WeakMap<
  PendingProseProposal,
  { scope: string; replacement?: WeakMap<Editor, ProseMirrorNode> }
>();

interface InlineAiDiffApi {
  showProvidedText: (
    text: string,
    opts: ProvidedTextOptions,
  ) => boolean | Promise<boolean>;
  accept: () => void;
  rejectOrAbort: () => void;
  getActiveStagingId: () => string | null;
}

export function proseStagingRecipient(
  sceneId: string,
  tabs: Parameters<typeof isSceneDisplayedInGroup>[2] & {
    activeGroupIndex: GroupIndex;
  },
): GroupIndex | null {
  const primary = isSceneDisplayedInGroup(sceneId, 0, tabs);
  const secondary = isSceneDisplayedInGroup(sceneId, 1, tabs);
  if (primary && secondary) return tabs.activeGroupIndex;
  if (primary) return 0;
  return secondary ? 1 : null;
}

/** 2 画面が同じ場面を出しているときだけ、受け取る画面を 1 つに絞る。 */
function acceptsStaging(
  sceneId: string,
  groupIndex: GroupIndex | undefined,
  tabs: Parameters<typeof proseStagingRecipient>[1],
): boolean {
  if (groupIndex === undefined) return true;
  return (
    !isSceneDisplayedInBothGroups(sceneId, tabs) ||
    proseStagingRecipient(sceneId, tabs) === groupIndex
  );
}

/**
 * Rust 側 accept/discard の「行が既に proposed でない」bail
 * (agent_writes.rs: "staging entry is not in proposed status") の判定。
 * Tauri invoke のエラーは環境により string / Error のどちらでも届く。
 */
function isRowNotProposedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("not in proposed status");
}

/**
 * Bridges agent/MCP prose_staging proposals into the inline-AI diff accept/reject UI.
 *
 * 受理判断そのものには prose_staging.base_version の stale 検査を課さない:
 * この経路は人間が「現在の本文」に重ねた diff を目視して受理する
 * human-in-the-loop であり、propose 後に本文が進んでいても最新本文ベースで
 * 判断できる。version 検査が適用可否を決めるのは無人適用 (headless) 側。
 * ただし surface 時の suppression (surfaceLatestProposal) は staleness を
 * 参照する — stale 行は headless 自動適用が適用せず `proposed` のまま残す
 * ため、「auto-apply が拾うから隠す」と永久に孤児化する。
 */
export function useAgentProseStaging(
  editor: Editor | null,
  sceneId: string | null,
  diffApi: InlineAiDiffApi,
  groupIndex?: GroupIndex,
  stagedProse?: StagedProsePorts,
) {
  const pending = useProseStagingStore((s) => s.pending);
  const clearPending = useProseStagingStore((s) => s.clear);
  const enqueue = useProseStagingStore((s) => s.enqueue);
  const { showProvidedText } = diffApi;
  const [applyingSession, setApplyingSession] = useState<string | null>(null);
  const applying = useRef<string | null>(null);
  const stagedBase = useRef<ReturnType<typeof captureStagedProse>>(null);
  const deferredInScene = useRef(new Set<string>());
  const pendingRevision = useRef(0);
  const [waiting, waitForSlot] = useState<string | null>(null);
  useLayoutEffect(() => {
    return () => {
      deferredInScene.current = new Set();
    };
  }, [sceneId]);
  const uncertain = useInlineAiStore(
    (s) => s.stagedProseUncertain && s.activeEditor === editor,
  );
  useEffect(() => {
    if (!uncertain) return;
    toast.error(i18next.t("inlineAi.proposalApplyUnknown"), {
      id: STAGED_PROSE_UNKNOWN_NOTICE_ID,
      duration: Infinity,
      dismissible: false,
    });
    return () => {
      toast.dismiss(STAGED_PROSE_UNKNOWN_NOTICE_ID);
    };
  }, [uncertain]);
  const idle = useInlineAiStore((s) => s.status === "idle");
  const failedAttempt = useRef<{
    editor: Editor;
    pending: NonNullable<typeof pending>;
    doc: ProseMirrorNode;
    unsaved: boolean;
  } | null>(null);
  const isSplit = useTabStore(
    (s) =>
      groupIndex !== undefined &&
      sceneId !== null &&
      isSceneDisplayedInBothGroups(sceneId, s),
  );
  const isRecipient = useTabStore(
    (s) => sceneId !== null && acceptsStaging(sceneId, groupIndex, s),
  );

  /**
   * シーンの最新 proposed 行を diff UI へ乗せる。mount 時と accept/reject
   * 完了後のチェーンが共用する (判定の食い違い防止)。
   *
   * Headless auto-apply owns appendable / anchored-insert proposals. If it is
   * enabled, do NOT surface them in the diff UI — the backlog drain / poller
   * will apply them, and showing a diff for an already-applied (now 'accepted')
   * row causes a double-apply and an "entry is not in proposed status" error
   * on accept. Non-anchored insert / replace are never auto-applied, so they
   * still surface for manual placement.
   *
   * 例外: stale (base_version 不一致) な行は auto-apply が適用せず
   * `proposed` のまま残す (autoApplyProse の stale 検知) ので、ここで隠すと
   * 誰にも拾われない孤児になる。stale 行は suppress せず diff UI に乗せる —
   * これが backlog / live 両経路の not-applied フォールバック
   * (proseStagingStore.enqueue) の、シーンを開いた時の受け皿になる。
   * この起動で自動適用が入れられなかった行 (isAutoApplyUnapplied) も、版が
   * 変わっていなくても suppress しない — 次に試すのは再起動の後の drain。
   */
  const surfaceLatestProposal = useCallback(
    async (
      targetSceneId: string,
      isCancelled?: () => boolean,
    ): Promise<void> => {
      const scope = grid.scope(targetSceneId);
      const current = useProseStagingStore.getState().pending;
      const base = current && gridBases.get(current);
      if (current && base) {
        const id = current.sceneId;
        // 同じ ID は受取面で文書種別も照合してから再読込する。
        if (id === targetSceneId) return;
        if (base.scope !== grid.scope(id)) {
          if (useProseStagingStore.getState().pending !== current) return;
          clearPending();
        } else if (proseStagingRecipient(id, useTabStore.getState()) !== null) {
          return waitForSlot(scope);
        }
      }
      const revision = pendingRevision.current;
      const deferred = deferredInScene.current;
      const load = () => loadLatestProposedProse(targetSceneId, [...deferred]);
      const cancelled = () =>
        isCancelled?.() ||
        scope !== grid.scope(targetSceneId) ||
        revision !== pendingRevision.current ||
        deferred !== deferredInScene.current;
      const isDeferredHere = (stagingId: string) => {
        if (!deferred.has(stagingId)) return false;
        if (useProseStagingStore.getState().pending?.stagingId === stagingId) {
          clearPending();
        }
        return true;
      };
      const projectId = getCurrentProjectId();
      const proposal = await load();
      if (cancelled() || !proposal || isDeferredHere(proposal.stagingId))
        return;
      if (useInlineAiStore.getState().status !== "idle") return;
      if (
        isHeadlessAppliable(proposal) &&
        !isAutoApplyUnapplied(proposal.stagingId) &&
        (await isAutoAcceptEnabled(projectId)) &&
        !(await isProseDeferred(projectId, proposal.stagingId))
      ) {
        let stale: boolean;
        try {
          stale = await isProposalStale(proposal);
        } catch (e) {
          // 判定不能は「非 stale = suppression 継続」に倒す。この proposal の
          // 所有者は headless drain/poller で、誤って enqueue すると適用済み
          // 内容の幽霊 diff (下の status 再読が防ぐレース) と同型事故になる。
          // 誤 suppress でも次回 mount / accept 後チェーンで再評価される。
          debugLog.warn(
            "proseStaging",
            "stale 判定に失敗 (suppress 継続)",
            errorDetail(e),
          );
          stale = false;
        }
        if (!stale) return;
      }
      if (cancelled() || isDeferredHere(proposal.stagingId)) return;
      // 幽霊 diff レースの防止: 上の suppression 判定 (IPC await) の間に
      // drain/poller が適用済みにしている可能性がある。enqueue 直前に DB を
      // 再読し、同一 stagingId がまだ最新 proposed 行のときだけ乗せる
      // (loadLatestProposedProse は status='proposed' のみ返す)。stagingId が
      // 入れ替わっていた場合も乗せない — 新しい行の suppression / stale 判定
      // はまだしていないので、次の mount / チェーンが改めて判定して拾う。
      // レース窓はこの再読〜enqueue の同期区間まで縮み、残余は accept 側の
      // not-in-proposed backstop (acceptWithStaging) が拾う。
      const fresh = await load();
      if (
        cancelled() ||
        !fresh ||
        isDeferredHere(fresh.stagingId) ||
        fresh.stagingId !== proposal.stagingId
      ) {
        return;
      }
      if (
        useProseStagingStore.getState().pending?.stagingId ===
          fresh.stagingId ||
        useInlineAiStore.getState().stagingId === fresh.stagingId
      ) {
        return;
      }
      // 参照も revision も変わらないまま、読込中に初めて見送られることがある。
      if (current && !base && gridBases.has(current)) {
        return waitForSlot(current.sceneId === targetSceneId ? null : scope);
      }
      enqueue(fresh);
    },
    [clearPending, enqueue],
  );

  useEffect(() => {
    if (!sceneId) return;
    let cancelled = false;
    const surface = (isCancelled: () => boolean) => {
      void surfaceLatestProposal(sceneId, isCancelled).catch((e) => {
        // reject を握って unhandled rejection を防ぐ。取りこぼしても次回
        // mount / accept 後チェーンで再ロードされる。
        debugLog.warn(
          "proseStaging",
          "proposal 再ロードに失敗",
          errorDetail(e),
        );
      });
    };
    surface(() => cancelled);
    const unsubscribe = useProseStagingStore.subscribe((state, previous) => {
      if (state.pending !== previous.pending) pendingRevision.current++;
      if (
        state.resurfaceSceneId !== sceneId ||
        state.resurfaceNonce === previous.resurfaceNonce
      )
        return;
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      surface(() => cancelled || !isCurrentMutationAuthority(authority));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sceneId, surfaceLatestProposal]);

  const owner = useTabStore(
    (s) => pending && proseStagingRecipient(pending.sceneId, s),
  );
  useEffect(() => {
    if (sceneId && idle && owner === null && waiting === grid.scope(sceneId)) {
      waitForSlot(null);
      useProseStagingStore.getState().requestResurface(sceneId);
    }
  }, [waiting, sceneId, idle, owner]);

  useEffect(() => {
    if (!editor || !sceneId || pending?.sceneId !== sceneId || !isRecipient) {
      return;
    }
    const key = documentKeyForEditor("scene", sceneId);
    const plain = !isSplit && !stagedProse;
    // 分割登録が残っている間は、表示中の一面だけが準備し、開始前には消費しない。
    const prepareSplit = plain && needsSplitInlineAiPreparation(editor, key);
    if (prepareSplit && groupIndex != null && groupIndex !== owner) return;
    const isScene = () =>
      getEditorDocumentKey(editor) === encodeDocumentKey(key) &&
      useTreeStore
        .getState()
        .nodes.some((n) => n.id === sceneId && n.nodeType === "scene");
    const checkScope = () => {
      if (useProseStagingStore.getState().pending !== pending) return false;
      const base = gridBases.get(pending);
      if (!base) return true;
      const scene = isScene();
      const sameScope = base.scope === grid.scope(sceneId);
      const samePane = base.replacement?.has(editor) ?? true;
      if (scene && sameScope && samePane) return true;
      clearPending();
      // 同じ作品で受取面が替わった置換は、本文変更と同じく次の開き直しまで出さない。
      if (scene && !sameScope)
        useProseStagingStore.getState().requestResurface(sceneId);
      return false;
    };
    if (!checkScope()) return;
    if (deferredInScene.current.has(pending.stagingId)) {
      clearPending();
      return;
    }

    const { stagingId, text, mode, replaceFrom, replaceTo } = pending;
    const originalRange =
      mode === "replace" && replaceFrom != null && replaceTo != null
        ? { from: replaceFrom, to: replaceTo }
        : null;
    const showImmediately = () => {
      failedAttempt.current = null;
      clearPending();
      void showProvidedText(
        text,
        originalRange
          ? { mode: "replace", stagingId, originalRange }
          : {
              mode: "insert",
              stagingId,
              insertPos:
                mode === "insert"
                  ? editor.state.selection.from
                  : editor.state.doc.content.size,
            },
      );
    };

    // 競合の帯は自動保存の予約を止め、帯を解決するまで予約が残る。直接の保存で
    // 本文が保存済みなら、残った予約は数えずに差分を出す（未保存の印は数える）。
    const hasUnsaved = () =>
      useEditorSessionStore.getState().isDocumentDirty(key) ||
      (!hasExternalEditConflictForStateKey(externalDocumentStateKey(key)) &&
        hasPendingOrFailedAutoSaveForDocument(key));
    let cancelled = false;
    let attempting = false;
    let deferredByBeat = false;
    let replacementBase: ProseMirrorNode | null = null;
    let deferredByGrid = false;
    const deferForGrid = () => {
      if (!grid.isGridBeatPending(sceneId) || !isScene()) return false;
      deferredByGrid = true;
      if (!gridBases.has(pending)) {
        const doc =
          attempting && replacementBase ? replacementBase : editor.state.doc;
        gridBases.set(pending, {
          scope: grid.scope(sceneId),
          replacement: originalRange ? new WeakMap([[editor, doc]]) : undefined,
        });
      }
      return true;
    };
    const replacementMoved = () =>
      replacementBase !== null &&
      !(isSplit
        ? areSplitInlineAiDocumentsEqual(editor.state.doc, replacementBase)
        : editor.state.doc.eq(replacementBase));
    const isCurrent = () =>
      !cancelled &&
      !editor.isDestroyed &&
      acceptsStaging(sceneId, groupIndex, useTabStore.getState()) &&
      (plain ||
        (stagedProse?.isCurrentEditor(editor) ??
          isSceneDisplayedInBothGroups(sceneId, useTabStore.getState()))) &&
      checkScope() &&
      !deferForGrid();
    const finish = (started: boolean) => {
      attempting = false;
      if (!started && cancelled && gridBases.has(pending)) return;
      if (started && useProseStagingStore.getState().pending === pending) {
        gridBases.delete(pending);
        failedAttempt.current = null;
        clearPending();
      } else if (deferredByGrid) {
        if (!grid.isGridBeatPending(sceneId)) retry();
      } else if (
        !started &&
        originalRange &&
        (!stagedProse || (isCurrent() && replacementMoved()))
      ) {
        // 置換は座標で当てるので、本文が変わった後に出し直すと別の箇所を指す。
        // ここで手放し、場面を開き直したときに読み直す。画面の切替や分割の
        // 終わりでも出し直さない。
        if (useProseStagingStore.getState().pending === pending) clearPending();
      } else if (deferredByBeat) {
        if (!isBeatStreaming(editor)) retry();
      } else if (!started && isCurrent()) {
        failedAttempt.current = {
          editor,
          pending,
          doc: editor.state.doc,
          unsaved: hasUnsaved(),
        };
      }
    };
    const tryShow = () => {
      if (
        attempting ||
        !isCurrent() ||
        !idle ||
        useInlineAiStore.getState().status !== "idle" ||
        (stagedProse &&
          (isBeatStreaming(editor) || (!isSplit && isEditorComposing(editor))))
      ) {
        return;
      }
      deferredByGrid = false;
      replacementBase =
        gridBases.get(pending)?.replacement?.get(editor) ?? null;
      if (replacementMoved()) return finish(false);
      if (plain && !prepareSplit) return showImmediately();
      const failed = failedAttempt.current;
      if (failed?.editor === editor && failed.pending === pending) {
        const unsaved = hasUnsaved();
        const recovered = failed.unsaved && !unsaved;
        failed.unsaved = unsaved;
        // 保存が失敗し続ける間は、打つたびに保存し直さない。
        if (!recovered && (unsaved || editor.state.doc.eq(failed.doc))) return;
      }
      attempting = true;
      deferredByBeat = false;
      if (originalRange) replacementBase ??= editor.state.doc;
      const captureStagedBase = stagedProse
        ? (sessionId: string) => {
            if (isBeatStreaming(editor)) {
              deferredByBeat = true;
              return false;
            }
            stagedBase.current = captureStagedProse(
              editor,
              pending,
              sessionId,
              stagedProse,
            );
            return stagedBase.current !== null;
          }
        : undefined;
      const atomic = captureStagedBase ? { captureStagedBase } : {};
      const show = () =>
        showProvidedText(
          text,
          originalRange
            ? {
                mode: "replace",
                stagingId,
                isCurrent,
                originalRange,
                ...atomic,
              }
            : {
                mode: "insert",
                stagingId,
                isCurrent,
                appendAtEnd: mode !== "insert",
                ...atomic,
              },
        );
      const handleError = (error: unknown) => {
        finish(false);
        debugLog.warn(
          "proseStaging",
          "proposal の表示に失敗",
          errorDetail(error),
        );
      };
      if (stagedProse && !isSplit && hasUnsaved()) {
        const canSave = () =>
          isCurrent() &&
          useInlineAiStore.getState().status === "idle" &&
          !isEditorComposing(editor);
        void saveDocument(key, canSave)
          .then(() => {
            if (!canSave() || replacementMoved() || hasUnsaved()) return false;
            return show();
          })
          .then(finish, handleError);
        return;
      }
      const started = show();
      if (typeof started === "boolean") finish(started);
      else void started.then(finish, handleError);
    };
    // 保存・transaction の処理中に、別の保存や差分を開始しない。
    const retry = () => queueMicrotask(tryShow);
    const offGrid = grid.subscribeGridBeatIdle(sceneId, retry);
    editor.on("transaction", retry);
    const compositionTarget = stagedProse && !isSplit ? editor.view.dom : null;
    compositionTarget?.addEventListener("compositionend", retry);
    const unsubscribeDirty = useEditorSessionStore.subscribe(retry);
    const unsubscribeAutoSave = subscribeAutoSaveUnsavedState(retry);
    const unsubscribeBeat =
      stagedProse && subscribeBeatStreamEnd(editor, retry);
    tryShow();
    return () => {
      cancelled = true;
      offGrid();
      editor.off("transaction", retry);
      compositionTarget?.removeEventListener("compositionend", retry);
      unsubscribeDirty();
      unsubscribeAutoSave();
      if (unsubscribeBeat) unsubscribeBeat();
    };
  }, [
    editor,
    sceneId,
    pending,
    clearPending,
    showProvidedText,
    groupIndex,
    owner,
    idle,
    isRecipient,
    isSplit,
    stagedProse,
  ]);

  // 単一スロット pending は同一シーン複数 blocked のうち 1 件しか保持
  // できない。accept/reject 完了後に次の proposed 行をチェーンで surface し、
  // ユーザーが順に処理できるようにする (diffApi.accept / rejectOrAbort は
  // 同期で inline-AI store を idle に戻すため、直後に surface 判定できる)。
  const surfaceNextInChain = useCallback(
    (isCurrent?: () => boolean) => {
      if (!sceneId || isCurrent?.() === false) return;
      const targetSceneId = sceneId;
      void (async () => {
        // accept/reject で編集された doc を dirty-gated flush (saveScene) で
        // 先に永続化してから次行を出す。accept は autosave を arm するだけで
        // 未保存のため、そのまま次行プレビュー (実テキストの history-less
        // 挿入) を doc に乗せると、armed タイマーの発火でプレビュー込み doc
        // が persist される (無帰属 AI テキストの焼き込み)。保存を確定させて
        // 「未保存の accept 内容とプレビューが同居する窓」自体を消す。
        // プレビュー表示後の残余タイマーは、エディタ側の「inline-AI 非 idle
        // 遷移で armed autosave を cancel する」effect が対で受け持つ。
        if (stagedProse) {
          await saveDocument(
            documentKeyForEditor("scene", targetSceneId),
            () =>
              isCurrent?.() !== false &&
              useInlineAiStore.getState().status === "idle",
          );
        } else {
          await saveScene(targetSceneId);
        }
        await surfaceLatestProposal(
          targetSceneId,
          () => isCurrent?.() === false,
        );
      })().catch((e) => {
        debugLog.warn("proseStaging", "チェーン再ロードに失敗", errorDetail(e));
      });
    },
    [sceneId, stagedProse, surfaceLatestProposal],
  );

  const acceptWithStaging = useCallback(async () => {
    if (applying.current) return;
    const stagingId = diffApi.getActiveStagingId();
    if (stagingId && stagedProse) {
      const base = stagedBase.current;
      if (
        !base ||
        base.proposal.stagingId !== stagingId ||
        base.sessionId !== useInlineAiStore.getState().sessionId
      )
        return;
      applying.current = base.sessionId;
      setApplyingSession(base.sessionId);
      try {
        const result = await applyStagedProse(
          base,
          stagedProse,
          diffApi.rejectOrAbort,
          surfaceNextInChain,
          enqueue,
          useInlineAiStore.getState().stagedProseUncertain,
        );
        if (useInlineAiStore.getState().sessionId === base.sessionId) {
          useInlineAiStore.setState({
            stagedProseUncertain: result === "unknown",
          });
        }
      } finally {
        applying.current = null;
        setApplyingSession(null);
      }
      return;
    }
    if (stagingId) {
      try {
        await agentAcceptProseStage(stagingId);
      } catch (err) {
        if (isRowNotProposedError(err)) {
          // Backstop: 行は既に accept/discard 済み (典型は surface 判定レース
          // をすり抜けた「drain/poller が先に適用した行」の幽霊 diff)。適用
          // せずプレビューを破棄して張り付きを解き、次の行をチェーンで乗せる。
          console.warn(
            "[proseStaging] staging row already finalized; discarding stale diff",
            err,
          );
          toast.info(i18next.t("inlineAi.proposalAlreadyFinalized"));
          diffApi.rejectOrAbort();
          surfaceNextInChain();
          return;
        }
        console.warn("[proseStaging] accept finalize failed", err);
        return;
      }
    }
    diffApi.accept();
    if (stagingId) surfaceNextInChain();
  }, [diffApi, surfaceNextInChain, stagedProse, enqueue]);

  const rejectWithStaging = useCallback(async () => {
    if (applying.current || useInlineAiStore.getState().stagedProseUncertain)
      return;
    const stagingId = diffApi.getActiveStagingId();
    if (stagingId) {
      try {
        await agentDiscardProseStage(stagingId);
      } catch (err) {
        console.warn("[proseStaging] discard finalize failed", err);
      }
    }
    diffApi.rejectOrAbort();
    if (stagingId) surfaceNextInChain();
  }, [diffApi, surfaceNextInChain]);

  const deferWithStaging = useCallback(async () => {
    const { sessionId, status, stagedProseUncertain, activeEditor } =
      useInlineAiStore.getState();
    if (
      applying.current ||
      stagedProseUncertain ||
      status !== "diffShown" ||
      !sessionId ||
      activeEditor !== editor
    )
      return;
    const stagingId = diffApi.getActiveStagingId();
    if (!stagingId) return;

    const deferred = deferredInScene.current;
    applying.current = sessionId;
    setApplyingSession(sessionId);
    const isCurrent = () =>
      deferred === deferredInScene.current &&
      useInlineAiStore.getState().sessionId === sessionId;
    try {
      try {
        await markProseDeferred(stagingId);
      } catch {
        if (isCurrent()) toast.error(i18next.t("inlineAi.deferFailed"));
        return;
      }
      if (deferred !== deferredInScene.current) return;
      deferred.add(stagingId);
      if (!isCurrent()) return;
      // 閉じた直後は、同じ場面に積まれていた差分も開かない。
      if (useProseStagingStore.getState().pending?.sceneId === sceneId) {
        clearPending();
      }
      diffApi.rejectOrAbort();
      toast.success(i18next.t("inlineAi.deferDone"));
    } finally {
      applying.current = null;
      setApplyingSession(null);
    }
  }, [clearPending, diffApi, editor, sceneId]);

  const isApplyingStagedProse = useInlineAiStore(
    (s) => applyingSession !== null && s.sessionId === applyingSession,
  );
  return {
    acceptWithStaging,
    rejectWithStaging,
    deferWithStaging,
    isApplyingStagedProse,
  };
}
