import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import {
  stagingPanes,
  useProseStagingStore,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import type {
  ReproposalNotice,
  StagingPane,
} from "@/features/agent-writes/reproposalPriority";
import { REPROPOSAL_PRIORITY_MS } from "@/features/agent-writes/reproposalPriorityTiming";
import {
  agentAcceptProseStage,
  agentDiscardProseStage,
  loadLatestProposedProse,
  loadProposedProseById,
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
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  registerDiscardHandler,
  saveDocument,
  saveScene,
  unregisterDiscardHandler,
} from "@/features/editor/editorSaveRegistry";
import {
  createEditorInstanceId,
  documentKeyForEditor,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  awaitCoordinatedDocumentMutationsForDocuments,
  currentDocumentMutationSettled,
  DocumentQuiescenceLimitError,
  hasPendingCoordinatedDocumentMutation,
  isExclusiveDocumentLeaseActive,
  subscribeExclusiveDocumentLease,
} from "../document/documentSaveCoordinator";
import {
  isBeatStreaming,
  subscribeBeatStreamEnd,
} from "../beat/insertBeatStream";
import { isGridBeatPending } from "../beat/gridBeatMutationQueue";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  hasPendingOrFailedAutoSaveForDocument,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { useTabStore, type GroupIndex } from "@/features/editor/tabStore";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  isSceneDisplayedInBothGroups,
  isSceneDisplayedInGroup,
  sameDocumentEditors,
} from "./editorDocumentRegistry";
import { isReorderActiveInSameDocument } from "./sameDocumentReorder";
import { useInlineAiStore } from "./inlineAiStore";
import type { ProposalSaveGuard } from "./proposalSaveNotice";
import type {
  InlineAiProjectionAuthority,
  ProvidedTextOptions,
} from "./useInlineAiDiff";
import { areSplitInlineAiDocumentsEqual } from "./prepareSplitInlineAi";

import {
  applyStagedProse,
  captureStagedProse,
  STAGED_PROSE_UNKNOWN_NOTICE_ID,
  type StagedProsePorts,
} from "./applyStagedProse";
import { isReorderActiveInEditor } from "../reorder/ReorderInteractionExtension";

const SAVE_WAIT_MS = REPROPOSAL_PRIORITY_MS;
const state = useProseStagingStore.getState;

function sceneOpen(sceneId: string) {
  return Array.from(stagingPanes).some((p) => p.sceneId === sceneId);
}

function pendingOccupied() {
  const { pending } = state();
  return (
    pending &&
    (sceneOpen(pending.sceneId) ||
      useInlineAiStore.getState().stagingId === pending.stagingId)
  );
}

// 帯中も直接保存で確定した同じ稿の予約だけを除き、失敗や保持は数える。
function hasUnsavedProse(key: DocumentKey, dedicated: boolean) {
  return (
    useEditorSessionStore.getState().isDocumentDirty(key) ||
    hasPendingOrFailedAutoSaveForDocument(key, dedicated)
  );
}

// 受取画面が替わると置換元の稿を比べられない。開き直すまで列に残す。
function canResumeAfterSave({ sceneId, mode }: PendingProseProposal) {
  return !state().gate[sceneId]?.paused && mode !== "replace";
}

function replacementBaseMoved(
  editor: Editor,
  base: ProseMirrorNode | null,
  isSplit: boolean,
) {
  return (
    base !== null &&
    !(isSplit
      ? areSplitInlineAiDocumentsEqual(editor.state.doc, base)
      : editor.state.doc.eq(base))
  );
}

function warnLoadFailure(error: unknown) {
  debugLog.warn("proseStaging", "proposal 再ロードに失敗", errorDetail(error));
}

function discard(proposal: PendingProseProposal) {
  setAutoApplyUnapplied(proposal.stagingId, true);
  state().discardHead(proposal);
}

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

// 未保存の印は文書単位なので、後から分割した相手側の破棄も見張る。
function guardSaveWait(
  key: DocumentKey,
  stagingId: string,
  notice: RefObject<ProposalSaveGuard | null>,
) {
  const ids = [0, 1].map(() => createEditorInstanceId("proposal-save-notice"));
  const guard: ProposalSaveGuard = {
    key,
    stagingId,
    authority: captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    ),
    reloadNonce:
      useExternalWriteStore.getState().reloadNonce[
        externalDocumentStateKey(key)
      ],
    active: true,
    stop() {
      if (!guard.active) return;
      guard.active = false;
      if (notice.current === guard) notice.current = null;
      guard.watch?.unsubscribe();
      for (const id of ids) unregisterDiscardHandler(key, id, guard.stop);
    },
  };
  ids.forEach((id, group) =>
    registerDiscardHandler(key, id, guard.stop, group),
  );
  return guard;
}

async function ownedByAutoApply(
  projectId: string,
  proposal: PendingProseProposal,
): Promise<boolean> {
  if (
    isHeadlessAppliable(proposal) &&
    !isAutoApplyUnapplied(proposal.stagingId) &&
    (await isAutoAcceptEnabled(projectId)) &&
    !(await isProseDeferred(projectId, proposal.stagingId))
  ) {
    try {
      return !(await isProposalStale(proposal));
    } catch (e) {
      // 判定不能なら二重適用を避けるため自動適用に任せ、次の表示機会に再評価する。
      debugLog.warn(
        "proseStaging",
        "stale 判定に失敗 (suppress 継続)",
        errorDetail(e),
      );
      return true;
    }
  }
  return false;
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
  projection?: InlineAiProjectionAuthority,
  paneGroup = groupIndex,
) {
  const pending = useProseStagingStore((s) => s.pending);
  const queueVersion = useProseStagingStore((s) => s.queueVersion);
  const pane = useRef<StagingPane & { visit: number }>({
    sceneId,
    isRecipient: false,
    visit: 0,
  });
  const shownRef = useRef<PendingProseProposal | null>(null);
  const decidedRef = useRef<PendingProseProposal | null>(null);
  const promoting = useRef(false);
  const blockedLatest = useRef<(() => void) | null>(null);
  const [reevalTick, reeval] = useState(0);
  const clearPending = useProseStagingStore((s) => s.clear);
  const enqueue = useProseStagingStore((s) => s.enqueue);
  const { showProvidedText } = diffApi;
  const [applyingSession, setApplyingSession] = useState<string | null>(null);
  const applying = useRef<string | null>(null);
  const stagedBase = useRef<ReturnType<typeof captureStagedProse>>(null);
  // 見送った提案は、同じ場面を開いている間は表示の経路に入れない。
  const dedicated = stagedProse !== undefined;
  const skipForGrid = useCallback(
    (stagingId: string) => {
      if (!sceneId) return false;
      if (dedicated && isGridBeatPending(sceneId))
        state().hideInScene(sceneId, stagingId);
      return state().gate[sceneId]?.hidden.has(stagingId) ?? false;
    },
    [dedicated, sceneId],
  );
  const saveNotice = useRef<ProposalSaveGuard | null>(null);
  const currentEditor = useRef(editor);
  useLayoutEffect(() => {
    currentEditor.current = editor;
    if (pending && pending.stagingId === saveNotice.current?.stagingId)
      saveNotice.current.stop();
  }, [editor, pending]);
  useLayoutEffect(() => {
    const current = pane.current;
    stagingPanes.add(current);
    return () => {
      saveNotice.current?.stop();
      stagingPanes.delete(current);
      if (sceneId && !sceneOpen(sceneId)) {
        const s = state();
        if (s.pending?.sceneId === sceneId) s.returnToHead(s.pending);
        const shown = shownRef.current;
        if (shown && shown !== decidedRef.current && s.gate[sceneId])
          s.returnToHead(shown);
        s.resetScene(sceneId);
      }
      shownRef.current = decidedRef.current = null;
      blockedLatest.current = null;
      failedAttempt.current = null;
      state().receiver?.update(current, true);
      // 再取得する保持には同じ pane を渡し、以前の照合だけを区別する。
      current.visit++;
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
  const status = useInlineAiStore((s) => s.status);
  const idle = status === "idle";
  useEffect(() => {
    if (idle) saveNotice.current?.watch?.check();
  }, [idle]);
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

  useLayoutEffect(() => {
    Object.assign(pane.current, {
      sceneId,
      projection,
      groupIndex: paneGroup,
      isRecipient,
    });
    state().receiver?.update(pane.current);
  });

  // 採否や延期を伴わない終了では、同じ場面を開き直すまで先頭で待つ。
  useEffect(() => {
    const shown = shownRef.current;
    if (!idle || !shown || applying.current !== null) return;
    if (shown !== decidedRef.current && state().gate[shown.sceneId]) {
      state().hideInScene(shown.sceneId, shown.stagingId);
      state().returnToHead(shown);
      setAutoApplyUnapplied(shown.stagingId, true);
    }
    shownRef.current = decidedRef.current = null;
  }, [idle, applyingSession]);

  useEffect(() => {
    if (
      !sceneId ||
      !isRecipient ||
      promoting.current ||
      applying.current !== null
    )
      return;
    const s = state();
    const gate = s.gate[sceneId];
    if (gate?.paused) return;
    const head = s.peekHead(sceneId);
    // 相手の表示開始でも枠は空く。差分が閉じたら、列を優先して一度だけ読み直す。
    if (!s.pending && status === "idle" && blockedLatest.current) {
      const resume = blockedLatest.current;
      blockedLatest.current = null;
      if (!head) resume();
    }
    if (!head) return;
    if (
      s.pending?.sceneId === sceneId &&
      gate?.waiting === s.pending.stagingId
    ) {
      discard(s.pending);
      reeval((n) => n + 1);
      return;
    }
    const visit = pane.current.visit;
    const waiting = gate?.waiting === head.stagingId;
    const key = documentKeyForEditor("scene", sceneId);
    const blocked = (editor: Editor) =>
      editor.isDestroyed ||
      hasPendingCoordinatedDocumentMutation(key) ||
      hasUnsavedProse(key, dedicated) ||
      hasExternalEditConflictForStateKey(externalDocumentStateKey(key)) ||
      isEditorComposing(editor) ||
      isBeatStreaming(editor) ||
      isReorderActiveInSameDocument(editor);
    const canPromote = () =>
      visit === pane.current.visit &&
      pane.current.isRecipient &&
      acceptsStaging(sceneId, groupIndex, useTabStore.getState()) &&
      useInlineAiStore.getState().status === "idle" &&
      !pendingOccupied() &&
      !state().gate[sceneId]?.paused &&
      state().peekHead(sceneId) === head &&
      !skipForGrid(head.stagingId);
    if (!canPromote()) return;
    let changed = false;
    if (waiting) {
      if (s.queue[sceneId].length > 1) {
        discard(head);
        reeval((n) => n + 1);
        return;
      }
      if (!canResumeAfterSave(head))
        return setAutoApplyUnapplied(head.stagingId, true);
      // 保存待ちで始まった期限は延ばさない。列へ戻った後は保存を発行せず、
      // 待ちが解けた時にだけ通常の先頭の照合に戻す。
      if (!editor || editor.isDestroyed) return;
      if (blocked(editor)) {
        const saved = currentDocumentMutationSettled(key);
        const wake = () =>
          queueMicrotask(() => {
            if (changed) return;
            // 打鍵ごとには描画しない。新たな保存が始まればその決着を待つ。
            if (
              saved ||
              hasPendingCoordinatedDocumentMutation(key) ||
              !blocked(editor)
            )
              reeval((n) => n + 1);
          });
        if (saved) {
          void saved.then(wake);
          return () => {
            changed = true;
          };
        }
        const peers = sameDocumentEditors(editor);
        const dom = editor.view.dom;
        for (const peer of peers) peer.on("transaction", wake);
        dom.addEventListener("compositionend", wake);
        const off = [
          subscribeExclusiveDocumentLease(key, wake),
          subscribeBeatStreamEnd(editor, wake),
          useExternalWriteStore.subscribe(wake),
          useEditorSessionStore.subscribe(wake),
          subscribeAutoSaveUnsavedState(wake),
        ];
        return () => {
          changed = true;
          for (const peer of peers) peer.off("transaction", wake);
          dom.removeEventListener("compositionend", wake);
          for (const unsubscribe of off) unsubscribe();
        };
      }
    }

    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    promoting.current = true;
    void (async () => {
      let failed = false;
      try {
        const row = await loadProposedProseById(head.stagingId, {
          projectId: authority.projectId,
          sceneId,
        });
        if (!isCurrentMutationAuthority(authority) || !canPromote()) return;
        if (waiting) {
          if (!editor || state().queue[sceneId].length > 1 || blocked(editor))
            return;
          if (failedAttempt.current?.pending.stagingId === head.stagingId)
            failedAttempt.current = null;
        }
        if (!row) s.removeHead(sceneId);
        else s.commitHead(sceneId, row);
      } catch (error) {
        failed = true;
        debugLog.warn("proseStaging", "提案の照合に失敗", errorDetail(error));
      } finally {
        promoting.current = false;
        // 照合の途中で届いた変化だけは、読込の例外でも一度評価する。
        if (!failed || changed) reeval((n) => n + 1);
      }
    })();
    return () => {
      changed = true;
    };
  }, [
    sceneId,
    isRecipient,
    groupIndex,
    skipForGrid,
    editor,
    dedicated,
    isSplit,
    pending,
    status,
    queueVersion,
    reevalTick,
    applyingSession,
  ]);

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
    async function surface(
      targetSceneId: string,
      isCancelled?: () => boolean,
      notice?: ReproposalNotice,
    ): Promise<void> {
      const visit = pane.current.visit;
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      const cancelled = () =>
        isCancelled?.() ||
        visit !== pane.current.visit ||
        !isCurrentMutationAuthority(authority) ||
        notice?.cancelled();
      const retryWhenIdle = () => {
        if (notice || pane.current.sceneId !== targetSceneId) return;
        blockedLatest.current = () => {
          if (cancelled()) return;
          void surface(targetSceneId, isCancelled).catch(warnLoadFailure);
        };
      };
      const occupied = () => {
        if (notice) return false;
        if (state().peekHead(targetSceneId)) return true;
        if (!pendingOccupied()) return false;
        if (state().pending?.sceneId !== targetSceneId) retryWhenIdle();
        return true;
      };
      if (occupied()) return;
      const hidden = () => state().gate[targetSceneId]?.hidden;
      const load = () =>
        loadLatestProposedProse(targetSceneId, Array.from(hidden() ?? []));
      const isDeferredHere = (stagingId: string) => {
        if (!hidden()?.has(stagingId)) return false;
        const p = state().pending;
        if (p?.stagingId === stagingId) state().returnToHead(p);
        return true;
      };
      const { projectId } = authority;
      const proposal = await load();
      if (cancelled()) return;
      if (!proposal) return notice?.release("no-target");
      if (isDeferredHere(proposal.stagingId))
        return notice?.release("suppressed");
      const ai = useInlineAiStore.getState();
      if (ai.status !== "idle") {
        // 初読中に別場面の差分が出ると、相手の pending は既に空いている。
        if (
          ai.status === "diffShown" &&
          ai.activeEditorGroup !== null &&
          ai.activeEditorGroup !== pane.current.groupIndex &&
          !isSceneDisplayedInGroup(
            targetSceneId,
            ai.activeEditorGroup,
            useTabStore.getState(),
          )
        )
          retryWhenIdle();
        return notice?.release("suppressed");
      }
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
        if (!stale) return notice?.release("suppressed");
      }
      if (cancelled()) return;
      if (isDeferredHere(proposal.stagingId))
        return notice?.release("suppressed");
      // 幽霊 diff レースの防止: 上の suppression 判定 (IPC await) の間に
      // drain/poller が適用済みにしている可能性がある。enqueue 直前に DB を
      // 再読し、同一 stagingId がまだ最新 proposed 行のときだけ乗せる
      // (loadLatestProposedProse は status='proposed' のみ返す)。stagingId が
      // 入れ替わっていた場合も乗せない — 新しい行の suppression / stale 判定
      // はまだしていないので、次の mount / チェーンが改めて判定して拾う。
      // レース窓はこの再読〜enqueue の同期区間まで縮み、残余は accept 側の
      // not-in-proposed backstop (acceptWithStaging) が拾う。
      const fresh = await load();
      if (cancelled()) return;
      if (!fresh) return notice?.release("no-target");
      if (isDeferredHere(fresh.stagingId)) return notice?.release("suppressed");
      if (fresh.stagingId !== proposal.stagingId)
        return notice?.release("no-target");
      if (
        notice?.deliver(
          fresh,
          skipForGrid(fresh.stagingId) ||
            useInlineAiStore.getState().status !== "idle",
        )
      )
        return;
      const current = state().pending;
      if (
        current?.stagingId === fresh.stagingId ||
        useInlineAiStore.getState().stagingId === fresh.stagingId
      ) {
        return;
      }
      // 見送る行の遅い照合は、別場面の追記の枠を変えない。
      if (
        current &&
        current.sceneId !== targetSceneId &&
        skipForGrid(fresh.stagingId)
      ) {
        return;
      }
      if (!occupied())
        enqueue(notice ? { ...fresh, receipt: notice.receipt } : fresh);
    },
    [enqueue, skipForGrid],
  );

  useEffect(() => {
    if (!sceneId) return;
    let cancelled = false;
    const surface = (isCancelled: () => boolean, notice?: ReproposalNotice) => {
      void surfaceLatestProposal(sceneId, isCancelled, notice).catch((e) => {
        notice?.release("load-failed");
        // reject を握って unhandled rejection を防ぐ。取りこぼしても次回
        // mount / accept 後チェーンで再ロードされる。
        warnLoadFailure(e);
      });
    };
    surface(() => cancelled);
    const unsubscribe = useProseStagingStore.subscribe((state, previous) => {
      if (
        state.resurfaceSceneId !== sceneId ||
        state.resurfaceNonce === previous.resurfaceNonce
      )
        return;
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      const current = pane.current;
      const notice = state.receiver?.notice(current, state.resurfaceNonce);
      const latest = current.latest;
      if (notice !== false)
        surface(
          () =>
            cancelled ||
            (latest !== undefined && latest !== current.latest) ||
            !isCurrentMutationAuthority(authority),
          notice,
        );
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sceneId, surfaceLatestProposal]);

  useEffect(() => {
    if (!sceneId || pending?.sceneId !== sceneId || !isRecipient) return;
    if (state().pending !== pending) return;
    let hold = state().reproposalHold;
    const canConsumePending = () => {
      if (hold && !hold.matches(pending, pane.current)) hold = null;
      return (
        state().pending === pending &&
        pending.receipt?.matches(pane.current) !== false &&
        !skipForGrid(pending.stagingId)
      );
    };
    let attempting = false;
    const consumable = canConsumePending();
    const ai = useInlineAiStore.getState();
    if (!consumable || !idle || ai.status !== "idle") {
      if (
        !attempting &&
        ai.stagingId !== pending.stagingId &&
        state().pending === pending
      ) {
        // 同じ画面で生成の終了を待つ再提示は、引渡し先を保つ。
        state().returnToHead(pending, consumable && ai.status === "generating");
        hold?.release("suppressed");
      }
      return;
    }
    if (state().gate[sceneId]?.paused) {
      state().returnToHead(pending);
      return hold?.release("suppressed");
    }
    if (!editor) return hold?.skipDisplay(false);

    const { stagingId, text, mode, replaceFrom, replaceTo } = pending;
    const rememberShown = () => {
      if (useInlineAiStore.getState().stagingId === stagingId) {
        shownRef.current = pending;
        decidedRef.current = null;
      }
      state().resetStreak(pending);
    };
    const originalRange =
      mode === "replace" && replaceFrom != null && replaceTo != null
        ? { from: replaceFrom, to: replaceTo }
        : null;
    if (!isSplit && !stagedProse) {
      failedAttempt.current = null;
      clearPending();
      const options: ProvidedTextOptions = originalRange
        ? { mode: "replace", stagingId, originalRange }
        : {
            mode: "insert",
            stagingId,
            insertPos:
              mode === "insert"
                ? editor.state.selection.from
                : editor.state.doc.content.size,
          };
      const show = () => {
        const started = showProvidedText(text, options);
        if (typeof started === "boolean") {
          if (started) rememberShown();
          return started;
        }
        return started.then((ok) => {
          if (ok) rememberShown();
          return ok;
        });
      };
      if (hold) hold.show(show);
      else void show();
      return;
    }

    const key = documentKeyForEditor("scene", sceneId);
    const hasUnsaved = () => hasUnsavedProse(key, !!stagedProse);
    let cancelled = false;
    let deferredByBeat = false;
    let replacementBase: ProseMirrorNode | null = null;
    // 並べ替えの途中に届いた置換の、届いた時の本文（並べ替えの後の比べ直しにだけ使う）。
    let reorderBase: ProseMirrorNode | null = null;
    let waiting = false;
    let waitGuard: ProposalSaveGuard | undefined;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (run: () => void) => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(waitTimer);
      if (run !== expire) waitGuard?.stop();
      run();
    };
    let stoppedByPriority = false;
    const stop = () => {
      cancelled = true;
      attempting = waiting = false;
      replacementBase = null;
      clearTimeout(waitTimer);
      waitGuard?.stop();
    };
    // 表示が idle を抜けた cleanup と、元の保存待ちの失効を区別する。
    const unsubscribePriority = useProseStagingStore.subscribe(
      (next, previous) => {
        if (
          next.pending !== pending &&
          previous.reproposalHold?.original(pending)
        ) {
          stoppedByPriority = true;
          stop();
        }
      },
    );
    const reportFailure = () => {
      state().failStreak(sceneId);
      state().markWaiting(pending);
      const paused = state().gate[sceneId].paused;
      if (paused && state().pending === pending) state().returnToHead(pending);
      toast.error(
        i18next.t(
          paused
            ? "inlineAi.proposalSavePaused"
            : "inlineAi.proposalSaveNotConfirmed",
        ),
      );
    };
    const expire = () => {
      if (state().pending !== pending) return;
      // 優先権の解放や pending の変更で表示側の stop が同期に走り得る。
      const guard = waitGuard;
      waitGuard = undefined;
      hold?.release("expired");
      attempting = false;
      replacementBase = null;
      if (state().pending === pending) clearPending();
      state().returnToHead(pending);
      reportFailure();
      if (!guard?.active) return;
      saveNotice.current?.stop();
      saveNotice.current = guard;
      const loadRemaining = async () => {
        const hidden = () => state().gate[sceneId]?.hidden.has(stagingId);
        if (hidden()) return null;
        // 開き直すと除外は空に戻る。今の場面で見送った別の提案も含めて比べる。
        const row = await loadLatestProposedProse(sceneId);
        if (
          !guard.active ||
          row?.stagingId !== stagingId ||
          (await ownedByAutoApply(guard.authority.projectId, row)) ||
          hidden()
        )
          return null;
        return row;
      };
      void import("./proposalSaveNotice")
        .then(({ watchProposalSave }) => {
          if (!guard.active) return;
          guard.watch = watchProposalSave(
            guard,
            () => currentEditor.current,
            loadRemaining,
            canResumeAfterSave,
          );
        })
        .catch((error) => {
          if (!guard.active) return;
          guard.stop();
          debugLog.warn(
            "proseStaging",
            "保存確認の読込みに失敗",
            errorDetail(error),
          );
        });
    };
    const startWait = () => {
      if (waiting) return;
      waiting = true;
      waitGuard = guardSaveWait(key, stagingId, saveNotice);
      waitTimer = setTimeout(() => settle(expire), SAVE_WAIT_MS);
    };
    const replacementMoved = () =>
      replacementBaseMoved(editor, replacementBase, isSplit);
    const isCurrent = () =>
      !cancelled &&
      !editor.isDestroyed &&
      canConsumePending() &&
      acceptsStaging(sceneId, groupIndex, useTabStore.getState()) &&
      (stagedProse?.isCurrentEditor(editor) ??
        isSceneDisplayedInBothGroups(sceneId, useTabStore.getState()));
    const finish = (started: boolean) => {
      if (stoppedByPriority) return;
      attempting = waiting = false;
      clearTimeout(waitTimer);
      waitGuard?.stop();
      if (started && state().pending === pending) rememberShown();
      hold?.release(started ? "shown" : "show-failed");
      if (started && state().pending === pending) {
        failedAttempt.current = null;
        clearPending();
      } else if (
        !started &&
        originalRange &&
        (!stagedProse || (isCurrent() && replacementMoved()))
      ) {
        // 置換は座標で当てるので、本文が変わった後に出し直すと別の箇所を指す。
        // ここで手放し、場面を開き直したときに読み直す。画面の切替や分割の
        // 終わりでも出し直さない。
        if (state().pending === pending) discard(pending);
      } else if (deferredByBeat) {
        if (!isBeatStreaming(editor)) retry();
      } else if (!started && isCurrent()) {
        // 並べ替えの途中（分割の相手の画面を含む）で始められなかった時は失敗として覚えない。
        // 覚えると、本文が変わらない限り出し直されない。並べ替えの終わりで試し直す。
        if (isReorderActiveInSameDocument(editor)) {
          // 試みの間に並べ替えが始まっていた時は tryShow が本文を覚えていないので、試みの基準を覚える。
          reorderBase ??= replacementBase;
          wakeOnPeerReorder();
        } else {
          failedAttempt.current = {
            editor,
            pending,
            doc: editor.state.doc,
            unsaved: hasUnsaved(),
          };
        }
      }
    };
    const tryShow = (settled = false) => {
      if (attempting || cancelled) return;
      if (!isCurrent()) return hold?.release("scope-changed");
      if (state().gate[sceneId]?.paused) return;
      // 保存の待ちの後の比べ直しは、並べ替えの途中でも先に行う。待ちの間に本文の順が動いていれば範囲が古い。
      if (settled && replacementMoved()) return finish(false);
      // 並べ替えの途中（分割の相手の画面を含む）は出さない。終わった次の変化で改めて試みる。
      // 置換は、途中で届いた時の本文を覚えておく。並べ替えで本文の順が変われば範囲が古い。
      if (isReorderActiveInSameDocument(editor)) {
        if (originalRange && reorderBase === null)
          reorderBase = editor.state.doc;
        wakeOnPeerReorder();
        return hold?.release("suppressed");
      }
      if (
        useInlineAiStore.getState().status !== "idle" ||
        (stagedProse &&
          (isBeatStreaming(editor) || (!isSplit && isEditorComposing(editor))))
      ) {
        return hold?.release("suppressed");
      }
      if (reorderBase !== null) {
        // 並べ替えが終わった後の最初の試みで、届いた時の本文と比べる。違えば範囲が古いので、
        // 既存の捨てる経路（置換の本文が動いた時）に乗せる。
        replacementBase = reorderBase;
        reorderBase = null;
        if (replacementMoved()) return finish(false);
      }
      // dirty 解除は列の決着より早い。集約の成否にかかわらず一度だけ再照合し、
      // この継続から次の保存や列待ちは始めない。
      const busy = stagedProse && hasPendingCoordinatedDocumentMutation(key);
      if (settled && (busy || hasUnsaved()))
        return hold?.release("save-failed");
      if (busy) {
        if (isExclusiveDocumentLeaseActive(key)) return;
        attempting = true;
        startWait();
        replacementBase = originalRange ? editor.state.doc : null;
        const authority = captureMutationAuthority(
          getCurrentProjectId(),
          getCurrentProjectId,
        );
        const resume = () => {
          // 先に積まれた再試行は決着後の再照合を通らないので、順番が来るまで始めさせない。
          if (isCurrentMutationAuthority(authority))
            queueMicrotask(() => {
              attempting = false;
              tryShow(true);
            });
          else {
            attempting = false;
            hold?.release("workspace-reset");
          }
        };
        void awaitCoordinatedDocumentMutationsForDocuments([key]).then(
          resume,
          (error) => {
            if (
              !(error instanceof DocumentQuiescenceLimitError) &&
              hold &&
              state().reproposalHold === hold
            )
              hold.release("save-failed");
            resume();
          },
        );
        return;
      }
      const failed = failedAttempt.current;
      if (failed?.editor === editor && failed.pending === pending) {
        const unsaved = hasUnsaved();
        const recovered = failed.unsaved && !unsaved;
        failed.unsaved = unsaved;
        // 保存が失敗し続ける間は、打つたびに保存し直さない。
        if (!recovered && (unsaved || editor.state.doc.eq(failed.doc)))
          return hold?.release("suppressed");
      }
      attempting = true;
      deferredByBeat = false;
      replacementBase = stagedProse && originalRange ? editor.state.doc : null;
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
        if (hasExternalEditConflictForStateKey(externalDocumentStateKey(key))) {
          // 帯の中では保存も表示も始めない。ここで立てた置換の基準を残すと、
          // 帯の中の一打を「対象が動いた」と誤認して提案を捨ててしまう。
          attempting = false;
          replacementBase = null;
          return hold?.release("suppressed");
        }
        const canSave = () =>
          isCurrent() &&
          useInlineAiStore.getState().status === "idle" &&
          !isEditorComposing(editor);
        const saved = () =>
          settle(() => {
            if (hold?.original(pending)) return hold.release("normal-save");
            if (!canSave() || replacementMoved() || hasUnsaved())
              return finish(false);
            attempting = false;
            tryShow();
          });
        startWait();
        const saving = saveDocument(key, canSave, { prepare: true });
        if (hold) hold.saving = saving;
        void saving
          .then(saved, (error) =>
            settle(() => {
              hold?.release("save-failed");
              if (
                isCurrent() &&
                !replacementMoved() &&
                !isReorderActiveInSameDocument(editor)
              )
                reportFailure();
              handleError(error);
            }),
          )
          .catch(handleError);
        return;
      }
      if (hold) return hold.show(show, finish, handleError);
      const started = show();
      if (typeof started === "boolean") finish(started);
      else void started.then(finish, handleError);
    };
    // 保存・transaction の処理中に、別の保存や差分を開始しない。
    const retry = (settled = false) => queueMicrotask(() => tryShow(settled));
    const onChange = () => retry();
    // 相手の画面で並べ替えが途中の間は、その画面の変化（並べ替えの終わり）を受けて試し直す。
    // こちらの画面には、相手の並べ替えの終わりで変化が来ないことがあるため。
    const peerWakes = new Map<Editor, () => void>();
    const wakeOnPeerReorder = () => {
      for (const peer of sameDocumentEditors(editor)) {
        if (peer === editor || peerWakes.has(peer)) continue;
        if (!isReorderActiveInEditor(peer)) continue;
        peer.on("transaction", onChange);
        peerWakes.set(peer, () => peer.off("transaction", onChange));
      }
    };
    editor.on("transaction", onChange);
    const compositionTarget = stagedProse && !isSplit ? editor.view.dom : null;
    compositionTarget?.addEventListener("compositionend", onChange);
    const unsubscribeLease = subscribeExclusiveDocumentLease(
      stagedProse ? key : null,
      onChange,
    );
    const unsubscribeDirty = useEditorSessionStore.subscribe(onChange);
    const unsubscribeAutoSave = subscribeAutoSaveUnsavedState(() =>
      retry(true),
    );
    const unsubscribeBeat =
      stagedProse && subscribeBeatStreamEnd(editor, onChange);
    tryShow();
    return () => {
      stop();
      unsubscribePriority();
      editor.off("transaction", onChange);
      for (const off of peerWakes.values()) off();
      peerWakes.clear();
      compositionTarget?.removeEventListener("compositionend", onChange);
      unsubscribeLease();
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
    idle,
    isRecipient,
    isSplit,
    skipForGrid,
    stagedProse,
  ]);

  // 採否の後、場面の列が空なら DB に残る提案を照合する。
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

  const beginApplying = useCallback((sessionId: string | null) => {
    if (sessionId != null) {
      applying.current = sessionId;
      setApplyingSession(sessionId);
    }
    return () => {
      if (sessionId == null || applying.current !== sessionId) return;
      applying.current = null;
      setApplyingSession((id) => (id === sessionId ? null : id));
    };
  }, []);

  // accept / rejectOrAbort は呼出し時の差分を操作するので、送信した差分と照合する。
  const beginDecision = useCallback(
    (stagingId: string) => {
      const { sessionId, activeEditor } = useInlineAiStore.getState();
      const visit = pane.current.visit;
      const key = pane.current.projection?.keyRef.current;
      const authority = captureMutationAuthority(
        getCurrentProjectId(),
        getCurrentProjectId,
      );
      return {
        release: beginApplying(sessionId),
        isCurrent: () => {
          const current = useInlineAiStore.getState();
          return (
            current.sessionId === sessionId &&
            current.activeEditor === activeEditor &&
            diffApi.getActiveStagingId() === stagingId &&
            pane.current.visit === visit &&
            pane.current.projection?.keyRef.current === key &&
            isCurrentMutationAuthority(authority)
          );
        },
      };
    },
    [beginApplying, diffApi],
  );

  const acceptWithStaging = useCallback(async () => {
    const { sessionId } = useInlineAiStore.getState();
    if (applying.current !== null && applying.current === sessionId) return;
    const stagingId = diffApi.getActiveStagingId();
    if (stagingId && stagedProse) {
      const base = stagedBase.current;
      if (
        !base ||
        base.proposal.stagingId !== stagingId ||
        base.sessionId !== sessionId
      )
        return;
      const release = beginApplying(base.sessionId);
      try {
        const result = await applyStagedProse(
          base,
          stagedProse,
          diffApi.rejectOrAbort,
          surfaceNextInChain,
          enqueue,
          useInlineAiStore.getState().stagedProseUncertain,
        );
        if (
          result !== "unknown" &&
          result !== "retry" &&
          shownRef.current === base.proposal
        )
          decidedRef.current = base.proposal;
        if (useInlineAiStore.getState().sessionId === base.sessionId) {
          useInlineAiStore.setState({
            stagedProseUncertain: result === "unknown",
          });
        }
      } finally {
        release();
      }
      return;
    }
    if (!stagingId) return diffApi.accept();
    const { isCurrent, release } = beginDecision(stagingId);
    try {
      try {
        await agentAcceptProseStage(stagingId);
      } catch (err) {
        if (!isCurrent()) return;
        if (isRowNotProposedError(err)) {
          // Backstop: 行は既に accept/discard 済み (典型は surface 判定レース
          // をすり抜けた「drain/poller が先に適用した行」の幽霊 diff)。適用
          // せずプレビューを破棄して張り付きを解き、次の行をチェーンで乗せる。
          console.warn(
            "[proseStaging] staging row already finalized; discarding stale diff",
            err,
          );
          toast.info(i18next.t("inlineAi.proposalAlreadyFinalized"));
          decidedRef.current = shownRef.current;
          diffApi.rejectOrAbort();
          surfaceNextInChain();
          return;
        }
        console.warn("[proseStaging] accept finalize failed", err);
        return;
      }
      if (!isCurrent()) return;
      decidedRef.current = shownRef.current;
      diffApi.accept();
      surfaceNextInChain();
    } finally {
      release();
    }
  }, [
    diffApi,
    surfaceNextInChain,
    stagedProse,
    enqueue,
    beginApplying,
    beginDecision,
  ]);

  const rejectWithStaging = useCallback(async () => {
    const { sessionId, stagedProseUncertain } = useInlineAiStore.getState();
    if (
      (applying.current !== null && applying.current === sessionId) ||
      stagedProseUncertain
    )
      return;
    const stagingId = diffApi.getActiveStagingId();
    if (!stagingId) return diffApi.rejectOrAbort();
    const { isCurrent, release } = beginDecision(stagingId);
    try {
      try {
        await agentDiscardProseStage(stagingId);
      } catch (err) {
        console.warn("[proseStaging] discard finalize failed", err);
      }
      if (!isCurrent()) return;
      decidedRef.current = shownRef.current;
      diffApi.rejectOrAbort();
      surfaceNextInChain();
    } finally {
      release();
    }
  }, [diffApi, surfaceNextInChain, beginDecision]);

  const deferWithStaging = useCallback(async () => {
    const { sessionId, status, stagedProseUncertain, activeEditor } =
      useInlineAiStore.getState();
    if (
      (applying.current !== null && applying.current === sessionId) ||
      stagedProseUncertain ||
      status !== "diffShown" ||
      !sessionId ||
      activeEditor !== editor
    )
      return;
    const stagingId = diffApi.getActiveStagingId();
    if (!stagingId) return;

    const visit = pane.current.visit;
    const release = beginApplying(sessionId);
    const isCurrent = () =>
      visit === pane.current.visit &&
      useInlineAiStore.getState().sessionId === sessionId;
    try {
      try {
        await markProseDeferred(stagingId);
      } catch {
        if (isCurrent()) toast.error(i18next.t("inlineAi.deferFailed"));
        return;
      }
      if (visit !== pane.current.visit || !sceneId) return;
      state().hideInScene(sceneId, stagingId);
      if (!isCurrent()) return;
      const queued = state().pending;
      if (queued?.sceneId === sceneId) state().returnToHead(queued);
      const shown = shownRef.current;
      if (shown?.stagingId === stagingId) {
        decidedRef.current = shown;
        state().returnToHead(shown);
      }
      diffApi.rejectOrAbort();
      toast.success(i18next.t("inlineAi.deferDone"));
    } finally {
      release();
    }
  }, [diffApi, editor, sceneId, beginApplying]);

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
