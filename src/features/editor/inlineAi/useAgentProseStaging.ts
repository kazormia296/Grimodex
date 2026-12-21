import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  sameProseStagingScope,
  useProseStagingStore,
  type ReproposalPriorityHold,
  type ReproposalReleaseReason,
} from "@/features/agent-writes/proseStagingStore";
import { REPROPOSAL_PRIORITY_MS } from "@/features/agent-writes/reproposalPriorityTiming";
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
import { documentKeyForEditor } from "@/features/editor/document/documentKey";
import {
  awaitCoordinatedDocumentMutationsForDocuments,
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
import { externalDocumentStateKey } from "@/features/concurrency/externalWriteStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  isSceneDisplayedInBothGroups,
  isSceneDisplayedInGroup,
} from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";
import { proseRevertWatch } from "./proseRevertWatch";
import { areSplitInlineAiDocumentsEqual } from "./prepareSplitInlineAi";
import type { ProvidedTextOptions } from "./useInlineAiDiff";

import {
  applyStagedProse,
  captureStagedProse,
  STAGED_PROSE_UNKNOWN_NOTICE_ID,
  type StagedProsePorts,
} from "./applyStagedProse";

export const SAVE_WAIT_MS = REPROPOSAL_PRIORITY_MS;

function currentScope(sceneId: string) {
  const { activeDocumentKey, projectionKey, activeEditorGroup } =
    useInlineAiStore.getState();
  return {
    sceneId,
    documentKey: activeDocumentKey,
    projectionKey,
    groupIndex: activeEditorGroup,
  };
}

function release(
  hold: ReproposalPriorityHold | null,
  reason: ReproposalReleaseReason,
) {
  if (!hold) return;
  const state = useProseStagingStore.getState();
  if (state.reproposalHold === hold)
    state.releaseReproposalPriority(hold, reason);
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
  const reproposalHold = useProseStagingStore((s) => s.reproposalHold);
  const supersededRequest = useProseStagingStore((s) =>
    s.supersededRequest?.stagingId === pending?.stagingId
      ? s.supersededRequest
      : null,
  );
  const resuming = useRef<ReproposalPriorityHold | null>(null);
  const awaitingNotice = useRef<ReproposalPriorityHold | null>(null);
  const clearPending = useProseStagingStore((s) => s.clear);
  const enqueue = useProseStagingStore((s) => s.enqueue);
  const { showProvidedText } = diffApi;
  const [applyingSession, setApplyingSession] = useState<string | null>(null);
  const applying = useRef<string | null>(null);
  const stagedBase = useRef<ReturnType<typeof captureStagedProse>>(null);
  // 見送った提案は、同じ場面を開いている間は表示の経路に入れない。
  const dedicated = stagedProse !== undefined;
  const skipForGrid = useMemo(() => {
    const skipped = new Set<string>();
    return (stagingId: string) => {
      if (!dedicated || !sceneId) return false;
      if (isGridBeatPending(sceneId)) skipped.add(stagingId);
      return skipped.has(stagingId);
    };
  }, [dedicated, sceneId]);
  const deferredInScene = useRef(new Set<string>());
  useLayoutEffect(() => {
    return () => {
      deferredInScene.current = new Set();
      awaitingNotice.current = resuming.current = null;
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

  useLayoutEffect(() => {
    if (!sceneId || !isRecipient) return;
    return () => {
      const hold = useProseStagingStore.getState().reproposalHold;
      if (hold?.scope.sceneId === sceneId) {
        release(
          hold,
          acceptsStaging(sceneId, groupIndex, useTabStore.getState())
            ? "left-scene"
            : "scope-changed",
        );
      }
    };
  }, [sceneId, groupIndex, isRecipient]);

  useLayoutEffect(() => {
    if (!sceneId || reproposalHold?.scope.sceneId !== sceneId || !isRecipient)
      return;
    const key = documentKeyForEditor("scene", sceneId);
    if (resuming.current !== reproposalHold)
      awaitingNotice.current = reproposalHold;
    const watch = proseRevertWatch.get(sceneId);
    // 元要求の直接保存ではなく自動保存で watch が消費された場合も、取消の通知がなければ終了。
    const unsubscribeSave =
      watch?.stagingId === reproposalHold.stagingId &&
      subscribeAutoSaveUnsavedState(() => {
        if (
          resuming.current === reproposalHold ||
          proseRevertWatch.get(sceneId) === watch ||
          hasPendingCoordinatedDocumentMutation(key)
        )
          return;
        release(
          reproposalHold,
          useEditorSessionStore.getState().isDocumentDirty(key)
            ? "save-failed"
            : "normal-save",
        );
      });
    const checkScope = () => {
      if (!sameProseStagingScope(reproposalHold.scope, currentScope(sceneId))) {
        release(reproposalHold, "scope-changed");
      }
    };
    checkScope();
    const unsubscribeScope = useInlineAiStore.subscribe((ai) => {
      // 自分の表示でも startGeneration が先に投影を設定する。成否は show の戻り値で受ける。
      if (ai.activeCommandId !== "agent-prose" || ai.activeEditor !== editor)
        checkScope();
    });
    const unsubscribeLease = subscribeExclusiveDocumentLease(key, () => {
      if (!isExclusiveDocumentLeaseActive(key))
        release(reproposalHold, "lease-released");
    });
    const unsubscribeQuiescence = subscribeQuiescenceLease(({ active }) => {
      if (!active) release(reproposalHold, "lease-released");
    });
    return () => {
      if (unsubscribeSave) unsubscribeSave();
      unsubscribeScope();
      unsubscribeLease();
      unsubscribeQuiescence();
    };
  }, [editor, sceneId, isRecipient, reproposalHold]);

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
      hold: ReproposalPriorityHold | null = null,
      nonce = 0,
    ): Promise<void> => {
      const deferred = deferredInScene.current;
      const load = () => loadLatestProposedProse(targetSceneId, [...deferred]);
      const cancelled = () => {
        if (isCancelled?.() || deferred !== deferredInScene.current) {
          release(hold, "scope-changed");
          return true;
        }
        return hold && useProseStagingStore.getState().reproposalHold !== hold;
      };
      const isDeferredHere = (stagingId: string) => {
        if (!deferred.has(stagingId)) return false;
        if (useProseStagingStore.getState().pending?.stagingId === stagingId) {
          clearPending();
        }
        return true;
      };
      const projectId = getCurrentProjectId();
      const proposal = await load();
      if (cancelled()) return;
      if (!proposal || (hold && proposal.stagingId !== hold.stagingId))
        return release(hold, "no-target");
      if (
        isDeferredHere(proposal.stagingId) ||
        useInlineAiStore.getState().status !== "idle"
      )
        return release(hold, "suppressed");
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
        if (!stale) return release(hold, "suppressed");
      }
      if (cancelled()) return;
      if (isDeferredHere(proposal.stagingId))
        return release(hold, "suppressed");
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
      if (!fresh || fresh.stagingId !== proposal.stagingId)
        return release(hold, "no-target");
      if (isDeferredHere(fresh.stagingId)) return release(hold, "suppressed");
      if (hold) {
        if (
          skipForGrid(fresh.stagingId) ||
          useInlineAiStore.getState().status !== "idle"
        )
          return release(hold, "suppressed");
        useProseStagingStore
          .getState()
          .handOffReproposal(hold, fresh, currentScope(targetSceneId), nonce);
        return;
      }
      const current = useProseStagingStore.getState().pending;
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
      enqueue(fresh);
    },
    [clearPending, enqueue, skipForGrid],
  );

  useEffect(() => {
    if (!sceneId) return;
    let cancelled = false;
    const surface = (
      isCancelled: () => boolean,
      hold: ReproposalPriorityHold | null = null,
      nonce?: number,
    ) => {
      void surfaceLatestProposal(sceneId, isCancelled, hold, nonce).catch(
        (e) => {
          release(hold, "load-failed");
          // reject を握って unhandled rejection を防ぐ。取りこぼしても次回
          // mount / accept 後チェーンで再ロードされる。
          debugLog.warn(
            "proseStaging",
            "proposal 再ロードに失敗",
            errorDetail(e),
          );
        },
      );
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
      const hold =
        state.reproposalHold?.scope.sceneId === sceneId
          ? state.reproposalHold
          : null;
      const prior = awaitingNotice.current;
      awaitingNotice.current = null;
      if (hold) {
        if (!acceptsStaging(sceneId, groupIndex, useTabStore.getState()))
          return;
        if (!state.supersedeStagedProposal(hold))
          return release(hold, "superseded");
        resuming.current = hold;
      }
      surface(
        () =>
          cancelled ||
          !isCurrentMutationAuthority(authority) ||
          (!hold &&
            prior?.scope.sceneId === sceneId &&
            !sameProseStagingScope(prior.scope, currentScope(sceneId))),
        hold,
        state.resurfaceNonce,
      );
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sceneId, groupIndex, surfaceLatestProposal]);

  useEffect(() => {
    if (!sceneId || pending?.sceneId !== sceneId || !isRecipient) return;
    const state = useProseStagingStore.getState();
    if (
      state.pending !== pending ||
      (state.supersededRequest?.stagingId === pending.stagingId &&
        state.supersededRequest !== supersededRequest)
    )
      return;
    const matches = (hold: ReproposalPriorityHold | null) =>
      hold?.stagingId === pending.stagingId && hold.scope.sceneId === sceneId;
    let hold = matches(state.reproposalHold) ? state.reproposalHold : null;
    const canConsumePending = () => {
      const current = useProseStagingStore.getState();
      return (
        current.pending === pending &&
        !skipForGrid(pending.stagingId) &&
        (!hold ||
          (current.reproposalHold === hold &&
            current.isReproposalPriorityHeld()))
      );
    };
    const abandon = (reason: ReproposalReleaseReason) => {
      if (!hold) return;
      release(hold, reason);
      if (useProseStagingStore.getState().pending === pending) clearPending();
    };
    if (hold && !state.isReproposalPriorityHeld()) return abandon("expired");
    if (!canConsumePending() || !editor) {
      abandon(editor ? "suppressed" : "no-target");
      return;
    }
    if (deferredInScene.current.has(pending.stagingId)) {
      release(hold, "suppressed");
      clearPending();
      return;
    }
    if (!idle || useInlineAiStore.getState().status !== "idle")
      return abandon("suppressed");

    const { stagingId, text, mode, replaceFrom, replaceTo } = pending;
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
      if (!hold) {
        void showProvidedText(text, options);
        return;
      }
      void (async () => {
        try {
          const started = await showProvidedText(text, options);
          release(hold, started ? "shown" : "show-failed");
        } catch {
          release(hold, "show-failed");
        }
      })();
      return;
    }

    const key = documentKeyForEditor("scene", sceneId);
    // 帯中も直接保存で確定した同じ稿の予約だけを除き、失敗や保持は数える。
    const hasUnsaved = () =>
      useEditorSessionStore.getState().isDocumentDirty(key) ||
      hasPendingOrFailedAutoSaveForDocument(key, !!stagedProse);
    let cancelled = false;
    let attempting = false;
    let deferredByBeat = false;
    let replacementBase: ProseMirrorNode | null = null;
    let waiting = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (run: () => void) => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(waitTimer);
      run();
    };
    const stop = () => {
      cancelled = true;
      attempting = waiting = false;
      replacementBase = null;
      clearTimeout(waitTimer);
    };
    // React の再描画より先に保存の継続が走っても、元の試みへ戻さない。
    const unsubscribePriority = useProseStagingStore.subscribe(
      (next, previous) => {
        if (cancelled) return;
        if (!hold && matches(next.reproposalHold)) hold = next.reproposalHold;
        if (
          (next.supersededRequest !== previous.supersededRequest &&
            next.supersededRequest?.stagingId === stagingId) ||
          (hold && next.reproposalHold !== hold)
        ) {
          stop();
          if (useProseStagingStore.getState().pending === pending)
            clearPending();
        }
      },
    );
    const expire = () => {
      release(hold, "expired");
      attempting = false;
      replacementBase = null;
      if (useProseStagingStore.getState().pending === pending) clearPending();
      toast.error(i18next.t("inlineAi.proposalSaveNotConfirmed"));
    };
    const replacementMoved = () =>
      replacementBase !== null &&
      !(isSplit
        ? areSplitInlineAiDocumentsEqual(editor.state.doc, replacementBase)
        : editor.state.doc.eq(replacementBase));
    const isCurrent = () =>
      !cancelled &&
      !editor.isDestroyed &&
      canConsumePending() &&
      acceptsStaging(sceneId, groupIndex, useTabStore.getState()) &&
      (stagedProse?.isCurrentEditor(editor) ??
        isSceneDisplayedInBothGroups(sceneId, useTabStore.getState()));
    const finish = (started: boolean) => {
      if (cancelled) return;
      attempting = false;
      if (hold) return release(hold, started ? "shown" : "show-failed");
      if (started && useProseStagingStore.getState().pending === pending) {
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
    const tryShow = (settled = false) => {
      if (attempting || cancelled) return;
      if (!isCurrent()) return release(hold, "scope-changed");
      if (
        useInlineAiStore.getState().status !== "idle" ||
        (stagedProse &&
          (isBeatStreaming(editor) || (!isSplit && isEditorComposing(editor))))
      ) {
        return release(hold, "suppressed");
      }
      // dirty 解除は列の決着より早い。集約の成否にかかわらず一度だけ再照合し、
      // この継続から次の保存や列待ちは始めない。
      const busy = stagedProse && hasPendingCoordinatedDocumentMutation(key);
      if (settled && replacementMoved()) return finish(false);
      if (settled && (busy || hasUnsaved()))
        return release(hold, "save-failed");
      if (busy) {
        if (isExclusiveDocumentLeaseActive(key)) return;
        attempting = true;
        replacementBase = originalRange ? editor.state.doc : null;
        const authority = captureMutationAuthority(
          getCurrentProjectId(),
          getCurrentProjectId,
        );
        const resume = () => {
          attempting = false;
          if (isCurrentMutationAuthority(authority)) retry(true);
          else release(hold, "workspace-reset");
        };
        void awaitCoordinatedDocumentMutationsForDocuments([key]).then(
          resume,
          () => (hold ? release(hold, "save-failed") : resume()),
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
          return release(hold, "suppressed");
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
          return release(hold, "suppressed");
        }
        const canSave = () =>
          isCurrent() &&
          useInlineAiStore.getState().status === "idle" &&
          !isEditorComposing(editor);
        const saved = () =>
          settle(() => {
            if (hold && resuming.current !== hold)
              return release(hold, "normal-save");
            if (!canSave() || replacementMoved() || hasUnsaved())
              return finish(false);
            attempting = false;
            tryShow();
          });
        waiting = true;
        waitTimer = setTimeout(() => settle(expire), SAVE_WAIT_MS);
        void saveDocument(key, canSave, { prepare: true })
          .then(saved, (error) =>
            settle(() => {
              release(hold, "save-failed");
              handleError(error);
            }),
          )
          .catch(handleError);
        return;
      }
      try {
        const started = show();
        if (typeof started === "boolean") finish(started);
        else void started.then(finish, handleError);
      } catch (error) {
        handleError(error);
      }
    };
    // 保存・transaction の処理中に、別の保存や差分を開始しない。
    const retry = (settled = false) => queueMicrotask(() => tryShow(settled));
    const onChange = () => retry();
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
    supersededRequest,
    clearPending,
    showProvidedText,
    groupIndex,
    idle,
    isRecipient,
    isSplit,
    skipForGrid,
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
