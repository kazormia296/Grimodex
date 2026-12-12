import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, ExternalLink, Wand2 } from "lucide-react";
import type { CodexEntry } from "../api";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import {
  phaseSummaryText,
  sameSummaryText,
  summaryLF,
} from "./phaseSummaryText";
import { CodexContentEditor } from "./CodexContentEditor";
import { DetailsSection } from "./DetailsSection";
import { PhaseIndicator } from "./PhaseIndicator";
import { extractPlainText } from "../prosemirrorTextExtractor";
import { generateSynopsisFromContent } from "@/features/chat/chatApi";
import type { SynopsisContentOwner } from "@/features/chat/synopsisContentOwner";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { defaultEditorNavigationPorts } from "@/features/editor/editorNavigationPorts";
import { writtenVersionOf } from "@/features/codex/writtenVersion";
import { usePhaseStore } from "../phaseStore";
import { useCodexStore } from "../codexStore";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import { useTreeStore } from "@/features/tree/treeStore";
import { resolveCodexState } from "../phaseResolver";
import type { TemporalAnchor } from "../phaseResolver";
import {
  resolveApplicablePhases,
  resolvePhaseEditState,
} from "../context/resolveApplicablePhases";
import { useAutoSave } from "@/hooks/useAutoSave";
import { isCenterBodyClaimed } from "@/features/editor/centerBodyClaims";
import {
  assertPhaseStillBased,
  phaseDraftBase,
  settlePhaseDraft,
  usePhaseDraftRestore,
  type PhaseDraft,
} from "./phaseDraftRestore";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import {
  createEditorInstanceId,
  detailDraftKey,
  type DocumentKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
  isDraftConflict,
} from "@/features/concurrency/externalWriteStore";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { useCompositionActivity } from "@/hooks/useCompositionActivity";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import {
  useDetailDraftConflict,
  useDropPhaseDraftConflicts,
} from "@/features/concurrency/useDetailDraftConflict";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";
import { rootCause } from "@/lib/debugLog";
import type { QuiescenceProviderFlushOptions } from "@/lib/quiescenceProviders";
import type { TimelapseDocumentRef } from "@/features/timelapse/documentCoverage";

interface DetailsTabProps {
  entry: CodexEntry;
  summaryOwner: SynopsisContentOwner;
  draftContextModeRef: React.RefObject<string>;
  summary: string;
  onSummaryChange: (value: string) => void;
  onContentChange: (
    content: string,
    timelapseDocument?: TimelapseDocumentRef,
  ) => void;
  onExternalSync?: (content: string) => void;
  contentReloadToken?: number;
  /** 別窓が同一 entry を編集中なら本文エディタを read-only にする。 */
  readOnly?: boolean;
  /** @deprecated Retained for existing callers after removal of the Phase notice. */
  onOpenTimeline?: () => void;
  /** 本文欄だけを mount したまま隠す（広い表示の中央が本文を持つ）。 */
  bodyHidden?: boolean;
  /** 本文欄から本文を書かない。 */
  bodyWriteBlocked?: boolean;
  /** タブの中央がある間と、その後の読み直しまで。欄は見せて入力を止める。 */
  bodyReadOnly?: boolean;
  /** タブの中央がこの項目を持つ。読むだけの理由を表示する。 */
  openInCentralTab?: boolean;
  /** 中央が閉じた後に DB を読み直した回数。本文欄を作り直す。 */
  bodyReloadToken?: number;
  /** この tab が持つ Phase の未保存を、親が保存し切るための口。 */
  phaseBodyFlushes?: Set<() => Promise<void>>;
  onBodySaved?: () => void;
}

export function DetailsTab({
  entry,
  summaryOwner,
  draftContextModeRef,
  summary,
  onSummaryChange,
  onContentChange,
  onExternalSync,
  contentReloadToken = 0,
  readOnly = false,
  bodyHidden = false,
  bodyWriteBlocked = false,
  bodyReadOnly = false,
  openInCentralTab = false,
  bodyReloadToken = 0,
  phaseBodyFlushes,
  onBodySaved,
}: DetailsTabProps) {
  const { t } = useTranslation();
  const emptyContent = !entry.content || entry.content === "{}";
  const [isGenerating, setIsGenerating] = useState(false);
  const summaryHidden = (
    draftMode: string,
    {
      entries,
      selectedEntry,
      completionTargets,
    }: ReturnType<typeof useCodexStore.getState>,
  ) => {
    const hiddenEntry = (row: CodexEntry) =>
      row.id === entry.id &&
      row.projectId === entry.projectId &&
      isCodexContextModeHiddenFromAi(row.contextMode);
    return (
      isCodexContextModeHiddenFromAi(draftMode) ||
      (selectedEntry !== null && hiddenEntry(selectedEntry)) ||
      entries.some(hiddenEntry) ||
      completionTargets.some(
        (row) =>
          row.id === entry.id &&
          isCodexContextModeHiddenFromAi(row.contextMode ?? ""),
      )
    );
  };
  const hideGenerateSummary = useCodexStore((s) =>
    summaryHidden(entry.contextMode, s),
  );

  // プレビューフェーズ管理（codexStore にリフトアップ済み — wide mode の中央 EditorPane と共有）
  const previewPhaseId = useCodexStore(
    (s) => s.previewPhaseByEntry[entry.id] ?? null,
  );
  const setPreviewPhase = useCodexStore((s) => s.setPreviewPhase);
  const setPreviewPhaseId = useCallback(
    (phaseId: string | null) => setPreviewPhase(entry.id, phaseId),
    [entry.id, setPreviewPhase],
  );
  const activeSceneId = useTreeStore((s) => s.activeSceneId);
  const phases = usePhaseStore((s) => s.phasesByEntry[entry.id]);
  const detailOverrides = usePhaseStore((s) => s.detailOverrides);
  const sceneTimeIndex = usePhaseStore((s) => s.sceneTimeIndex);
  const resolutionMode = usePhaseStore((s) => s.resolutionMode);
  const updatePhase = usePhaseStore((s) => s.updatePhase);
  const loadPhasesForEntry = usePhaseStore((s) => s.loadPhasesForEntry);

  // アクティブシーン変更時にプレビューをリセット
  useEffect(() => {
    setPreviewPhase(entry.id, null);
  }, [activeSceneId, entry.id, setPreviewPhase]);

  const currentPhaseResolution = useMemo(
    () =>
      activeSceneId
        ? resolveApplicablePhases({
            phases: phases ?? [],
            index: sceneTimeIndex,
            mode: resolutionMode,
            anchor: { kind: "scene", sceneId: activeSceneId },
          })
        : null,
    [activeSceneId, phases, sceneTimeIndex, resolutionMode],
  );

  const activePhaseEditState = useMemo(
    () =>
      currentPhaseResolution
        ? resolvePhaseEditState(currentPhaseResolution, {
            // null なら上書き元がなく、既に入力用の Base prop をそのまま使う。
            summary: null,
            content: entry.content ?? "{}",
          })
        : null,
    [currentPhaseResolution, entry.content],
  );
  const activePhase = activePhaseEditState?.targetPhase ?? null;
  const activeResolvedDetailValues = useMemo(() => {
    if (!activePhase || !currentPhaseResolution) return null;

    // Keep only Phase-owned values here. DetailsSection already owns the Base
    // values and falls back to them when no Phase has touched a definition.
    // Applying every applicable Phase in resolver order preserves inheritance
    // when the active Phase leaves a field unset.
    const values = new Map<string, string | null>();
    for (const phase of currentPhaseResolution.applicablePhases) {
      for (const override of detailOverrides[phase.id] ?? []) {
        values.set(override.definitionId, override.value ?? null);
      }
    }
    return values;
  }, [activePhase, currentPhaseResolution, detailOverrides]);

  // プレビュー用の解決済み状態を計算（プレビューモード時のみ）
  const previewResolvedState = useMemo(() => {
    if (previewPhaseId == null || !phases) return null;

    let previewAnchor: TemporalAnchor;
    if (previewPhaseId === "__base__") {
      previewAnchor = { kind: "base" };
    } else {
      previewAnchor = { kind: "phase", phaseId: previewPhaseId };
    }

    const phaseDetailsMap = new Map(
      phases.map((p) => [p.id, detailOverrides[p.id] ?? []]),
    );

    return resolveCodexState(
      {
        summary: null,
        content: entry.content ?? "{}",
        contextMode: entry.contextMode ?? "mentioned",
      },
      phases,
      phaseDetailsMap,
      new Map(),
      previewAnchor,
      sceneTimeIndex,
      resolutionMode,
    );
  }, [
    previewPhaseId,
    phases,
    detailOverrides,
    sceneTimeIndex,
    resolutionMode,
    entry.content,
    entry.contextMode,
  ]);

  // モードフラグ
  const isPreviewMode = previewPhaseId != null;
  const isActivePhaseSummaryMode = !isPreviewMode && activePhase !== null;
  const isActivePhaseContentMode = !isPreviewMode && activePhase !== null;
  const [phaseContentReloadToken, setPhaseContentReloadToken] = useState(0);
  const phaseVersionsRef = useRef(new Map<string, number>());
  const phaseWriteTailsRef = useRef(new Map<string, Promise<void>>());
  const phaseQueuedWritesRef = useRef(new Map<string, number>());
  const phaseEditorInstanceIdRef = useRef(createEditorInstanceId("phase-mini"));
  const pendingPhaseSummariesRef = useRef(new Map<string, PhaseDraft>());
  // 版の照合用の生値とは別に、取り込んだ（または保存できた）平文を持つ。
  const phaseSummaryBases = useRef(new Map<string, string>());
  const pendingPhaseContentsRef = useRef(new Map<string, PhaseDraft>());
  const phaseRetiredRef = useRef(false);
  const phaseReloadingRef = useRef(0);
  const activePhaseId = isActivePhaseContentMode
    ? (activePhase?.id ?? null)
    : null;
  /** 今表示している phase。保存先を読む間に切り替わるので、読んだ後はこれを見る。 */
  const shownPhaseIdRef = useRef(activePhaseId);
  shownPhaseIdRef.current = activePhaseId;
  const activePhaseDocumentKey = useMemo<DetailDraftSource | null>(
    () =>
      activePhaseId
        ? { kind: "codex", id: entry.id, phaseId: activePhaseId }
        : null,
    [activePhaseId, entry.id],
  );
  const entryPhaseConflict = useExternalWriteStore((state) => {
    const found = state.conflicts.filter(
      (conflict) =>
        conflict.documentKey?.kind === "codex" &&
        conflict.documentKey.id === entry.id &&
        conflict.documentKey.phaseId !== null,
    );
    // 外の書込みの衝突があれば、下書きの衝突より先に解く。
    return found.find((conflict) => !isDraftConflict(conflict)) ?? found[0];
  });
  const conflictPhaseId =
    entryPhaseConflict?.documentKey?.kind === "codex"
      ? entryPhaseConflict.documentKey.phaseId
      : null;
  // 下書きの衝突の鍵（`draftOnly`）は帯だけに使い、保存の側には素の鍵を渡す。
  const conflictSessionKey = useMemo<DetailDraftSource | null>(
    () =>
      conflictPhaseId
        ? { kind: "codex", id: entry.id, phaseId: conflictPhaseId }
        : null,
    [conflictPhaseId, entry.id],
  );
  // Keep a conflict-staged Phase as the session owner even if scene/preview
  // navigation changes which Phase is currently rendered. Otherwise the old
  // paused drafts remain queued with no banner capable of resolving them.
  const phaseSessionDocumentKey = conflictSessionKey ?? activePhaseDocumentKey;
  const phaseSessionId =
    phaseSessionDocumentKey?.kind === "codex"
      ? phaseSessionDocumentKey.phaseId
      : null;
  const phaseSessionDocumentStateKey = phaseSessionDocumentKey
    ? externalDocumentStateKey(phaseSessionDocumentKey)
    : null;
  const phaseSessionReloadNonce = useExternalWriteStore((state) =>
    phaseSessionDocumentStateKey
      ? (state.reloadNonce[phaseSessionDocumentStateKey] ?? 0)
      : 0,
  );
  const draft = useDetailDraftConflict(phaseSessionDocumentKey);
  const rootRef = useRef<HTMLDivElement>(null);
  const readComposition = useCompositionActivity(rootRef);
  useDropPhaseDraftConflicts(entry.id);
  const hasEntryPhaseConflict = entryPhaseConflict !== undefined;
  const seenPhaseReloadRef = useRef({
    stateKey: phaseSessionDocumentStateKey,
    nonce: phaseSessionReloadNonce,
    draftNonce: draft.reloadNonce,
  });

  const documentKeyForPhase = useCallback(
    (phaseId: string): DetailDraftSource => ({
      kind: "codex",
      id: entry.id,
      phaseId,
    }),
    [entry.id],
  );

  const markPhaseDirty = useCallback(
    (phaseId: string) => {
      useEditorSessionStore
        .getState()
        .setDocumentDirty(
          documentKeyForPhase(phaseId),
          true,
          phaseEditorInstanceIdRef.current,
        );
    },
    [documentKeyForPhase],
  );

  const clearPhaseDirtyIfSettled = useCallback(
    (phaseId: string) => {
      if (pendingPhaseSummariesRef.current.has(phaseId)) return;
      if (pendingPhaseContentsRef.current.has(phaseId)) return;
      if ((phaseQueuedWritesRef.current.get(phaseId) ?? 0) > 0) return;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(
          documentKeyForPhase(phaseId),
          false,
          phaseEditorInstanceIdRef.current,
        );
    },
    [documentKeyForPhase],
  );

  // 版を取り直すと版の検査で止まらなくなるので、残る下書きは書く前に値で比べる。
  const adoptPhaseVersion = useCallback((phaseId: string, version: number) => {
    phaseVersionsRef.current.set(phaseId, version);
    for (const drafts of [pendingPhaseSummariesRef, pendingPhaseContentsRef]) {
      const draft = drafts.current.get(phaseId);
      if (draft) draft.verify = true;
    }
  }, []);

  useEffect(() => {
    if (!activePhase || !activePhaseId) return;
    // Capture the version when this Phase editor session becomes active.
    // Same-id store refreshes must not advance the base under a stale buffer.
    adoptPhaseVersion(activePhaseId, activePhase.version ?? 0);
    // intentional: reset only when the active Phase identity changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePhaseId]);

  useEffect(() => {
    if (!activePhaseDocumentKey || !activePhaseId) return;
    const instanceId = phaseEditorInstanceIdRef.current;
    const handlePeerSave = (
      binding: LoadedEditorBinding,
      _persistedContent?: object,
      _context?: unknown,
      _bodylessFrom?: number,
      comparedVersion?: number,
    ) => {
      if (
        binding.kind === "codex" &&
        binding.id === entry.id &&
        binding.phaseId === activePhaseId
      ) {
        // 相手が照合した版が自分の版の時だけ取り込む。違えば間に別の書込みがあり、
        // この欄はその中身を持っていない。
        if (
          comparedVersion !== undefined &&
          phaseVersionsRef.current.get(activePhaseId) === comparedVersion
        ) {
          phaseVersionsRef.current.set(activePhaseId, binding.loadedVersion);
        }
        clearPhaseDirtyIfSettled(activePhaseId);
      }
    };
    registerPersistedBindingHandler(
      activePhaseDocumentKey,
      instanceId,
      handlePeerSave,
    );
    return () =>
      unregisterPersistedBindingHandler(
        activePhaseDocumentKey,
        instanceId,
        handlePeerSave,
      );
  }, [
    activePhaseDocumentKey,
    activePhaseId,
    clearPhaseDirtyIfSettled,
    entry.id,
  ]);

  const persistPhasePatch = useCallback(
    (
      phaseId: string,
      initialVersion: number,
      data: Parameters<typeof updatePhase>[1],
      context?: QuiescenceProviderFlushOptions,
    ) => {
      if (!phaseVersionsRef.current.has(phaseId)) {
        phaseVersionsRef.current.set(phaseId, initialVersion);
      }
      phaseQueuedWritesRef.current.set(
        phaseId,
        (phaseQueuedWritesRef.current.get(phaseId) ?? 0) + 1,
      );
      const summaries = pendingPhaseSummariesRef.current;
      const summaryDraft =
        data.summaryOverride !== undefined && summaries.get(phaseId);
      const prior =
        phaseWriteTailsRef.current.get(phaseId) ?? Promise.resolve();
      const run = prior
        .catch(() => {})
        .then(async () => {
          // 本文の順番待ち中に差し替わった概要は次の予約に任せる。
          if (summaryDraft && summaries.get(phaseId) !== summaryDraft) return;
          // 書込み後の読取だけが失敗することもある。版の拒否と分かる時だけ元に戻す。
          const previous = phaseSummaryBases.current.get(phaseId);
          if (summaryDraft) phaseSummaryBases.current.delete(phaseId);
          let failureCause: unknown;
          const baseVersion =
            phaseVersionsRef.current.get(phaseId) ?? initialVersion;
          const updated = await updatePhase(phaseId, data, {
            baseVersion,
            ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
            onFailure: (cause) => {
              failureCause = cause;
            },
            // 拒まれた文は残っているので、帯で「保持」か「再読み込み」を選んで
            // もらう。帯が無いと、古い版のままの保存が拒まれ続ける。
            onConflict: () => {
              if (summaryDraft && previous !== undefined) {
                phaseSummaryBases.current.set(phaseId, previous);
              }
              if (
                phaseRetiredRef.current ||
                (!pendingPhaseSummariesRef.current.has(phaseId) &&
                  !pendingPhaseContentsRef.current.has(phaseId))
              ) {
                return;
              }
              useExternalWriteStore.getState().pushConflict({
                documentKey: detailDraftKey(documentKeyForPhase(phaseId)),
                sceneId: entry.id,
                domain: "codex",
                opType: "codex.update",
                entityId: entry.id,
              });
            },
          });
          if (!updated) {
            throw new AlreadyNotifiedSaveError(
              `phase save not persisted: ${phaseId}`,
              { cause: failureCause },
            );
          }
          if (summaryDraft)
            phaseSummaryBases.current.set(phaseId, summaryDraft.value);
          // 読み直した版は間の外の書込みを含みうる。この書込みが作った版を持つ。
          const written = writtenVersionOf(updated);
          phaseVersionsRef.current.set(phaseId, written);
          const documentKey: DocumentKey = {
            kind: "codex",
            id: updated.entryId,
            phaseId,
          };
          announcePersistedBinding(
            documentKey,
            phaseEditorInstanceIdRef.current,
            {
              kind: "codex",
              id: updated.entryId,
              phaseId,
              loadedVersion: written,
            },
            undefined,
            undefined,
            data.contentOverride === undefined ? baseVersion : undefined,
            baseVersion,
          );
          return updated;
        })
        .finally(() => {
          const remaining =
            (phaseQueuedWritesRef.current.get(phaseId) ?? 1) - 1;
          if (remaining > 0) {
            phaseQueuedWritesRef.current.set(phaseId, remaining);
          } else {
            phaseQueuedWritesRef.current.delete(phaseId);
          }
        });
      phaseWriteTailsRef.current.set(
        phaseId,
        run.then(
          () => {},
          () => {},
        ),
      );
      return run;
    },
    [documentKeyForPhase, entry.id, updatePhase],
  );

  // フェーズsummaryのローカル状態（入力ラグ防止）
  const storedPhaseSummary = activePhaseEditState?.summary ?? null;
  const phaseSummary = useMemo(
    () => phaseSummaryText(storedPhaseSummary),
    [storedPhaseSummary],
  );
  const [phaseSummaryLocal, setPhaseSummaryLocal] = useState(
    phaseSummary ?? summary,
  );
  const latestBaseSummary = useRef(summary);
  latestBaseSummary.current = summary;
  const inheritedSummary = useRef<string | null>(null);
  inheritedSummary.current =
    activePhase?.summaryOverride === null ? (phaseSummary ?? summary) : null;
  const acceptPhaseSummary = useCallback((phaseId: string, text: string) => {
    phaseSummaryBases.current.set(phaseId, text);
    setPhaseSummaryLocal(text);
  }, []);

  useEffect(() => {
    if (!activePhaseId) return;
    const pending = pendingPhaseSummariesRef.current.get(activePhaseId);
    if (pending) setPhaseSummaryLocal(pending.value);
    else acceptPhaseSummary(activePhaseId, phaseSummary ?? summary);
    // プレビュー解除も含めて、版を取り直す時だけ表示を差し替える。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePhaseId]);

  useEffect(() => {
    if (!activePhaseId || phaseSummary !== null) return;
    if (pendingPhaseSummariesRef.current.has(activePhaseId)) return;
    acceptPhaseSummary(activePhaseId, summary);
    // Base の表示が変わった時だけ継承欄に反映する（同じ ID の store 更新は除く）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary]);

  // 中央が閉じて読み直した行は、版と要約を組で受ける。要約の下書き（未保存、
  // 失敗中）がある間は欄を残し、版も進めない（保存は版の拒否になり、通知が出る）。
  useEffect(() => {
    if (!bodyReloadToken || !activePhase || !activePhaseId) return;
    if (pendingPhaseSummariesRef.current.has(activePhaseId)) return;
    adoptPhaseVersion(activePhaseId, activePhase.version ?? 0);
    acceptPhaseSummary(activePhaseId, phaseSummary ?? summary);
    // intentional: only when the body was re-read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyReloadToken]);

  // Phase summaryの自動保存（1秒デバウンス）
  const phaseRetireOptions = {
    onActivate: () => {
      phaseRetiredRef.current = false;
    },
    onRetire: () => {
      phaseRetiredRef.current = true;
    },
  };
  const phaseSummaryAutoSave = useAutoSave(
    useCallback(
      async (context?: QuiescenceProviderFlushOptions) => {
        const drafts = pendingPhaseSummariesRef.current;
        for (const [phaseId, snapshot] of [...drafts]) {
          if (drafts.get(phaseId) !== snapshot) continue;
          if (snapshot.verify) {
            await assertPhaseStillBased("summary", phaseId, snapshot, {
              documentKey: documentKeyForPhase(phaseId),
              entryId: entry.id,
              retired: phaseRetiredRef.current,
            });
            if (drafts.get(phaseId) !== snapshot) continue;
          }
          const base = phaseSummaryBases.current.get(phaseId);
          if (sameSummaryText(base, snapshot.value)) {
            // 入力保留中に継承元が変わっていても、次の入力は今の表示を土台にする。
            if (
              shownPhaseIdRef.current === phaseId &&
              snapshot.base === null &&
              inheritedSummary.current !== null &&
              !phaseRetiredRef.current
            ) {
              acceptPhaseSummary(phaseId, inheritedSummary.current);
            }
          } else {
            const written = await persistPhasePatch(
              phaseId,
              snapshot.initialVersion,
              { summaryOverride: snapshot.value },
              context,
            );
            if (!written) continue;
          }
          settlePhaseDraft(drafts, phaseId, snapshot);
          clearPhaseDirtyIfSettled(phaseId);
        }
      },
      [
        acceptPhaseSummary,
        clearPhaseDirtyIfSettled,
        documentKeyForPhase,
        entry.id,
        persistPhasePatch,
      ],
    ),
    1000,
    phaseRetireOptions,
  );
  const {
    schedule: schedulePhaseSummarySave,
    cancel: cancelPhaseSummarySave,
    pause: pausePhaseSummarySave,
    resume: resumePhaseSummarySave,
    flush: flushPhaseSummarySave,
  } = phaseSummaryAutoSave;

  // Phase content uses the same per-Phase write chain and loaded version as
  // summary, so the two debounce lanes cannot issue parallel CAS writes.
  const phaseContentAutoSave = useAutoSave(
    useCallback(
      async (context?: QuiescenceProviderFlushOptions) => {
        const pending = [...pendingPhaseContentsRef.current.entries()];
        for (const [phaseId, snapshot] of pending) {
          await assertPhaseStillBased("content", phaseId, snapshot, {
            documentKey: documentKeyForPhase(phaseId),
            entryId: entry.id,
            retired: phaseRetiredRef.current,
          });
          await persistPhasePatch(
            phaseId,
            snapshot.initialVersion,
            {
              contentOverride: snapshot.value,
            },
            context,
          );
          settlePhaseDraft(pendingPhaseContentsRef.current, phaseId, snapshot);
          clearPhaseDirtyIfSettled(phaseId);
          onBodySaved?.();
        }
      },
      [
        clearPhaseDirtyIfSettled,
        documentKeyForPhase,
        entry.id,
        onBodySaved,
        persistPhasePatch,
      ],
    ),
    2000,
    { ...phaseRetireOptions, detachedOwner: () => `codex:${entry.id}` },
  );
  const {
    schedule: schedulePhaseContentSave,
    cancel: cancelPhaseContentSave,
    pause: pausePhaseContentSave,
    resume: resumePhaseContentSave,
    flush: flushPhaseContentSave,
  } = phaseContentAutoSave;

  useEffect(() => {
    if (!phaseBodyFlushes) return;
    const flush = async () => {
      await Promise.allSettled([flushPhaseSummarySave()]);
      await flushPhaseContentSave();
    };
    phaseBodyFlushes.add(flush);
    return () => {
      // unmount の保存が走行中の間は親が待てるように残し、決着したら外す
      // （失敗した下書きは AutoSave が持ち続ける）。
      void Promise.allSettled([
        flushPhaseSummarySave(),
        flushPhaseContentSave(),
      ]).then(() => phaseBodyFlushes.delete(flush));
    };
  }, [flushPhaseContentSave, flushPhaseSummarySave, phaseBodyFlushes]);

  useEffect(() => {
    if (hasEntryPhaseConflict) {
      pausePhaseSummarySave();
      pausePhaseContentSave();
    } else {
      resumePhaseSummarySave();
      resumePhaseContentSave();
    }
  }, [
    hasEntryPhaseConflict,
    pausePhaseContentSave,
    pausePhaseSummarySave,
    resumePhaseContentSave,
    resumePhaseSummarySave,
  ]);

  // 保存できなかった下書きを、開き直した欄へ戻す（問 90）。
  const markPhaseEdited = usePhaseDraftRestore({
    entryId: entry.id,
    activePhaseId,
    fields: {
      summary: {
        drafts: pendingPhaseSummariesRef.current,
        autoSave: phaseSummaryAutoSave,
        canRestore: () => !readOnly && phaseReloadingRef.current === 0,
        show: setPhaseSummaryLocal,
      },
      content: {
        drafts: pendingPhaseContentsRef.current,
        autoSave: phaseContentAutoSave,
        // 中央が本文を持つ間は戻さない。
        canRestore: () =>
          !readOnly &&
          phaseReloadingRef.current === 0 &&
          !bodyWriteBlocked &&
          !isCenterBodyClaimed("codex", entry.id),
        show: () => setPhaseContentReloadToken((token) => token + 1),
      },
    },
    initialVersion: (phaseId) => phaseVersionsRef.current.get(phaseId) ?? 0,
    markDirty: markPhaseDirty,
    clearDirtyIfSettled: clearPhaseDirtyIfSettled,
  });

  const refreshPhaseBinding = useCallback(
    async (phaseId: string, allowMissing = false) => {
      await (phaseWriteTailsRef.current.get(phaseId) ?? Promise.resolve());
      await loadPhasesForEntry(entry.id);

      const phaseState = usePhaseStore.getState();
      const latest = phaseState.phasesByEntry[entry.id]?.find(
        (phase) => phase.id === phaseId,
      );
      if (!latest) {
        if (allowMissing) {
          return { latest: null, summaryText: "" };
        }
        throw new Error(`Phase '${phaseId}' no longer exists`);
      }

      const resolution = activeSceneId
        ? resolveApplicablePhases({
            phases: phaseState.phasesByEntry[entry.id] ?? [],
            index: phaseState.sceneTimeIndex,
            mode: phaseState.resolutionMode,
            anchor: { kind: "scene", sceneId: activeSceneId },
          })
        : null;
      const editState = resolution
        ? resolvePhaseEditState(resolution, {
            summary: null,
            content: entry.content ?? "{}",
          })
        : null;
      return {
        latest,
        summaryText:
          editState?.targetPhase?.id === phaseId
            ? (phaseSummaryText(editState.summary) ?? latestBaseSummary.current)
            : (phaseSummaryText(latest.summaryOverride) ?? ""),
      };
    },
    [activeSceneId, entry.content, entry.id, loadPhasesForEntry],
  );

  useEffect(() => {
    const seen = seenPhaseReloadRef.current;
    if (seen.stateKey !== phaseSessionDocumentStateKey) {
      seenPhaseReloadRef.current = {
        stateKey: phaseSessionDocumentStateKey,
        nonce: phaseSessionReloadNonce,
        draftNonce: draft.reloadNonce,
      };
      return;
    }
    if (!phaseSessionDocumentKey || !phaseSessionId) return;
    // 下書きの帯の再読み込みでは、中央と共有の衝突は片付けない。
    const shared = seen.nonce !== phaseSessionReloadNonce;
    if (!shared && seen.draftNonce === draft.reloadNonce) return;
    seen.nonce = phaseSessionReloadNonce;
    seen.draftNonce = draft.reloadNonce;

    let cancelled = false;
    phaseReloadingRef.current += 1;
    const isExplicitReload =
      !shared ||
      hasExternalEditConflictForStateKey(phaseSessionDocumentStateKey!);
    const compositionAtStart = readComposition().generation;
    const summaryAtStart = pendingPhaseSummariesRef.current.get(phaseSessionId);
    const contentAtStart =
      pendingPhaseContentsRef.current.get(phaseSessionId)?.value;
    void (async () => {
      try {
        const { latest, summaryText } = await refreshPhaseBinding(
          phaseSessionId,
          true,
        );
        if (cancelled) return;

        // 読む間に打った文は捨てない。利用者が選んでいない読み直しでは、
        // 保存待ちの文も捨てない。帯に回る時は版を取り込まない。
        const composition = readComposition();
        const pendingSummary =
          pendingPhaseSummariesRef.current.get(phaseSessionId);
        const pendingContent =
          pendingPhaseContentsRef.current.get(phaseSessionId);
        if (
          latest &&
          (composition.isComposing ||
            composition.generation !== compositionAtStart ||
            (pendingSummary && pendingSummary !== summaryAtStart) ||
            (pendingContent && pendingContent.value !== contentAtStart) ||
            (!isExplicitReload && (pendingSummary || pendingContent)))
        ) {
          useExternalWriteStore.getState().pushConflict({
            documentKey: draft.draftKey!,
            sceneId: entry.id,
            domain: "codex",
            opType: "codex.update",
            entityId: entry.id,
          });
          return;
        }

        if (latest) {
          phaseVersionsRef.current.set(phaseSessionId, latest.version ?? 0);
        }
        pendingPhaseSummariesRef.current.delete(phaseSessionId);
        pendingPhaseContentsRef.current.delete(phaseSessionId);
        if (latest && activePhaseId === phaseSessionId) {
          acceptPhaseSummary(phaseSessionId, summaryText);
          setPhaseContentReloadToken((token) => token + 1);
        }
        useEditorSessionStore
          .getState()
          .setDocumentDirty(
            phaseSessionDocumentKey,
            false,
            phaseEditorInstanceIdRef.current,
          );
        const { shiftConflict } = useExternalWriteStore.getState();
        if (shared) shiftConflict(phaseSessionDocumentKey);
        shiftConflict(draft.draftKey!);
      } catch (error) {
        if (cancelled) return;
        toast.error(t("autoSave.failed", { reason: rootCause(error) }));
      } finally {
        phaseReloadingRef.current -= 1;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    acceptPhaseSummary,
    activePhaseId,
    draft.draftKey,
    draft.reloadNonce,
    entry.id,
    readComposition,
    phaseSessionDocumentKey,
    phaseSessionDocumentStateKey,
    phaseSessionId,
    phaseSessionReloadNonce,
    refreshPhaseBinding,
    t,
  ]);

  const handlePhaseKeepMine = useCallback(async () => {
    if (!phaseSessionId) return;
    const summaries = pendingPhaseSummariesRef.current;
    const summaryAtStart = summaries.get(phaseSessionId);
    const { latest, summaryText } = await refreshPhaseBinding(phaseSessionId);
    const summaryDraft = summaries.get(phaseSessionId);
    const changed = () =>
      new AlreadyNotifiedSaveError("Phase summary changed during Keep Mine");
    if (summaryDraft && summaryDraft !== summaryAtStart) throw changed();
    if (latest) {
      phaseVersionsRef.current.set(phaseSessionId, latest.version ?? 0);
    }
    // 打って土台から変えた欄は、手元の版を残すと選んだので比べずに書く。
    if (summaryDraft) {
      const base = phaseSummaryBases.current.get(phaseSessionId);
      // 古い表示への戻しと、読み直した上書きに既に一致する入力は送らない。
      const fresh =
        base === undefined || latest?.summaryOverride == null
          ? undefined
          : summaryText;
      if (
        sameSummaryText(base, summaryDraft.value) ||
        sameSummaryText(fresh, summaryDraft.value)
      ) {
        summaries.delete(phaseSessionId);
      } else {
        summaryDraft.verify = false;
        if (fresh !== undefined)
          phaseSummaryBases.current.set(phaseSessionId, fresh);
        else if (!sameSummaryText(base, summaryText))
          phaseSummaryBases.current.delete(phaseSessionId);
      }
    }
    const content = pendingPhaseContentsRef.current.get(phaseSessionId);
    if (content) {
      if (content.value === content.base)
        pendingPhaseContentsRef.current.delete(phaseSessionId);
      else content.verify = false;
    }
    // ほかの欄は読み直した値を表示する。古い表示に打ち足すと、外の値が消える。
    if (shownPhaseIdRef.current === phaseSessionId) {
      if (!pendingPhaseSummariesRef.current.has(phaseSessionId)) {
        acceptPhaseSummary(phaseSessionId, summaryText);
      }
      if (
        !bodyWriteBlocked &&
        !pendingPhaseContentsRef.current.has(phaseSessionId)
      ) {
        setPhaseContentReloadToken((token) => token + 1);
      }
    }
    clearPhaseDirtyIfSettled(phaseSessionId);
    if (bodyWriteBlocked && phaseSessionDocumentKey) {
      // base の帯と同じ順：要約を書き切ってから、中央に版を取り直させる。
      const pending = summaries.get(phaseSessionId);
      if (pending) {
        const written = await persistPhasePatch(
          phaseSessionId,
          pending.initialVersion,
          {
            summaryOverride: pending.value,
          },
        );
        if (!written) throw changed();
        settlePhaseDraft(summaries, phaseSessionId, pending);
        if (summaries.size === 0) cancelPhaseSummarySave();
        clearPhaseDirtyIfSettled(phaseSessionId);
      }
      return keepMineInStandaloneEditor(
        phaseSessionDocumentKey,
        draft.conflicted,
      );
    }
    if (pendingPhaseSummariesRef.current.has(phaseSessionId)) {
      schedulePhaseSummarySave();
    }
    if (pendingPhaseContentsRef.current.has(phaseSessionId)) {
      schedulePhaseContentSave();
    }
  }, [
    acceptPhaseSummary,
    bodyWriteBlocked,
    cancelPhaseSummarySave,
    clearPhaseDirtyIfSettled,
    draft.conflicted,
    persistPhasePatch,
    phaseSessionDocumentKey,
    phaseSessionId,
    refreshPhaseBinding,
    schedulePhaseContentSave,
    schedulePhaseSummarySave,
  ]);

  const handlePhaseReload = useCallback(() => {
    cancelPhaseSummarySave();
    cancelPhaseContentSave();
    // 捨てるのは帯の phase の分だけ。ほかの phase の下書きは予約に戻す
    // （取り消したままだと保存されず、閉じると消える）。
    const hasOthers = (drafts: Map<string, PhaseDraft>) =>
      [...drafts.keys()].some((phaseId) => phaseId !== phaseSessionId);
    if (hasOthers(pendingPhaseSummariesRef.current)) {
      schedulePhaseSummarySave();
    }
    if (hasOthers(pendingPhaseContentsRef.current)) {
      schedulePhaseContentSave();
    }
  }, [
    cancelPhaseContentSave,
    cancelPhaseSummarySave,
    phaseSessionId,
    schedulePhaseContentSave,
    schedulePhaseSummarySave,
  ]);

  // Base contentを表示の折りたたみ状態
  const [showBaseContent, setShowBaseContent] = useState(false);

  // プレビューsummary（プレビューモードのみ）
  const baseSummary = summaryPlain(summary);
  const previewSummary =
    isPreviewMode && previewResolvedState?.summary != null
      ? summaryLF(previewResolvedState.summary)
      : null;
  const hasPreviewSummary =
    previewSummary != null && !sameSummaryText(baseSummary, previewSummary);

  // Contentエディタのkeyとinitial content
  // - activePhaseContentMode: フェーズのcontentOverrideで初期化、フェーズ変更時に再マウント
  // - previewMode: ベースcontentで初期化、externalContentでオーバーライド
  // - base: entry.content
  const contentEditorKey = `${
    isActivePhaseContentMode
      ? `phase-${activePhase?.id ?? "none"}-${phaseContentReloadToken}`
      : isPreviewMode
        ? `preview-${previewPhaseId}`
        : `base-${contentReloadToken}`
  }-${bodyReloadToken}`;

  const contentForEditor = isActivePhaseContentMode
    ? ((activePhase &&
        pendingPhaseContentsRef.current.get(activePhase.id)?.value) ??
      activePhaseEditState?.content ??
      "")
    : emptyContent
      ? ""
      : entry.content;

  // externalContentはプレビューモードのみ使用
  const contentExternalContent =
    isPreviewMode &&
    previewResolvedState != null &&
    previewResolvedState.content !== (entry.content ?? "{}")
      ? previewResolvedState.content
      : null;

  // Summary変更ハンドラ
  const handleSummaryChange = (value: string) => {
    if (isPreviewMode) return;
    if (isActivePhaseSummaryMode && activePhase) {
      setPhaseSummaryLocal(value);
      markPhaseDirty(activePhase.id);
      markPhaseEdited("summary", activePhase.id);
      const prior = pendingPhaseSummariesRef.current.get(activePhase.id);
      pendingPhaseSummariesRef.current.set(activePhase.id, {
        value,
        base: prior
          ? prior.base
          : phaseDraftBase(
              "summary",
              activePhase,
              phaseVersionsRef.current.get(activePhase.id),
            ),
        verify: prior?.verify,
        initialVersion:
          phaseVersionsRef.current.get(activePhase.id) ??
          activePhase.version ??
          0,
      });
      schedulePhaseSummarySave();
    } else {
      onSummaryChange(value);
    }
  };

  // Content変更ハンドラ
  const handleContentChange = (
    newContent: string,
    timelapseDocument?: TimelapseDocumentRef,
  ) => {
    if (isPreviewMode) return;
    if (isActivePhaseContentMode && activePhase) {
      markPhaseDirty(activePhase.id);
      markPhaseEdited("content", activePhase.id);
      const prior = pendingPhaseContentsRef.current.get(activePhase.id);
      pendingPhaseContentsRef.current.set(activePhase.id, {
        value: newContent,
        base: prior
          ? prior.base
          : phaseDraftBase(
              "content",
              activePhase,
              phaseVersionsRef.current.get(activePhase.id),
            ),
        verify: prior?.verify,
        initialVersion:
          phaseVersionsRef.current.get(activePhase.id) ??
          activePhase.version ??
          0,
      });
      schedulePhaseContentSave();
    } else {
      onContentChange(newContent, timelapseDocument);
    }
  };

  // ContentエディタのentryId（フェーズ/プレビューモード時はsceneContentStore連携を無効化）
  const contentEntryId =
    isActivePhaseContentMode || isPreviewMode ? undefined : entry.id;

  const handlePhaseExternalSync = useCallback(() => {
    if (!activePhaseId) return;
    // The peer EditorPane now owns persistence of the body it just broadcast.
    // Drop an older mini-editor debounce snapshot so it cannot overwrite that
    // newer full document after adopting the peer's advanced version.
    pendingPhaseContentsRef.current.delete(activePhaseId);
    clearPhaseDirtyIfSettled(activePhaseId);
  }, [activePhaseId, clearPhaseDirtyIfSettled]);

  const contentExternalSync = isPreviewMode
    ? undefined
    : isActivePhaseContentMode
      ? handlePhaseExternalSync
      : onExternalSync;
  const contentLiveDocumentKey = isPreviewMode
    ? null
    : isActivePhaseContentMode
      ? activePhaseDocumentKey
      : undefined;

  return (
    <div ref={rootRef} className="space-y-3">
      {phaseSessionDocumentKey && (
        <ExternalEditConflictBanner
          nodeId={entry.id}
          documentKey={
            entryPhaseConflict && isDraftConflict(entryPhaseConflict)
              ? draft.draftKey
              : phaseSessionDocumentKey
          }
          editorInstanceId={phaseEditorInstanceIdRef.current}
          // 共有の帯で保持を選んだ時も、下書きの衝突を残さない。
          onKeepMine={async () => {
            const needsBodyChoice = await handlePhaseKeepMine();
            draft.drop();
            if (
              needsBodyChoice &&
              entryPhaseConflict &&
              !isDraftConflict(entryPhaseConflict)
            ) {
              throw new AlreadyNotifiedSaveError(
                "The shared conflict is still open",
              );
            }
          }}
          onReload={handlePhaseReload}
        />
      )}
      <PhaseIndicator
        entry={entry}
        previewPhaseId={previewPhaseId}
        onPreviewChange={setPreviewPhaseId}
      />

      {/* Summary */}
      <div>
        <label className="mb-1 block text-xs font-medium">
          {t("codex.detail.summaryLabel")}
        </label>
        {hasPreviewSummary ? (
          // フェーズプレビュー中: 解決済み値を読み取り専用表示
          <div className="border-l-2 border-primary pl-2">
            <p className="rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground">
              {previewSummary || (
                <span className="text-muted-foreground">
                  {t("codex.detail.empty")}
                </span>
              )}
            </p>
            {baseSummary && (
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Base: {baseSummary}
              </p>
            )}
          </div>
        ) : isActivePhaseSummaryMode ? (
          // アクティブフェーズがsummaryを上書き中: フェーズ値を編集可能表示
          <div className="border-l-2 border-primary pl-2">
            <textarea
              value={phaseSummaryLocal}
              onChange={(e) => handleSummaryChange(e.target.value)}
              rows={3}
              className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm"
              placeholder={t("codex.detail.phaseSummaryPlaceholder")}
            />
            {baseSummary && (
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Base: {baseSummary}
              </p>
            )}
          </div>
        ) : (
          <textarea
            data-testid="codex-detail-summary"
            value={readOnly || isPreviewMode ? baseSummary : summary}
            onChange={(e) => handleSummaryChange(e.target.value)}
            readOnly={readOnly || isPreviewMode}
            rows={3}
            className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm read-only:opacity-60"
            placeholder="Short description..."
          />
        )}
        {/* S5: hint when summary is empty but content exists */}
        {summary === "" &&
          !emptyContent &&
          !isActivePhaseSummaryMode &&
          !isPreviewMode && (
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t("codex.detail.summaryHint")}
            </p>
          )}
        {/* M4: AI auto-generate button */}
        {!hideGenerateSummary &&
          summary === "" &&
          !emptyContent &&
          !isActivePhaseSummaryMode &&
          !isPreviewMode && (
            <button
              type="button"
              data-testid="codex-generate-summary"
              disabled={isGenerating}
              onClick={async () => {
                // On-demand AI generation of persisted text → bodyWrite gate
                // (same generateSynopsisFromContent primitive as scene synopsis).
                if (blockIfPolicyOff("bodyWrite")) return;
                if (blockIfUnlicensed()) return;
                if (
                  summaryHidden(
                    draftContextModeRef.current,
                    useCodexStore.getState(),
                  )
                )
                  return;
                setIsGenerating(true);
                try {
                  const plainText = extractPlainText(entry.content ?? "{}");
                  const generated = await generateSynopsisFromContent(
                    entry.name,
                    plainText,
                    summaryOwner,
                  );
                  onSummaryChange(generated);
                } catch {
                  toast.error(t("codex.detail.aiSummaryFailed"));
                } finally {
                  setIsGenerating(false);
                }
              }}
              className="mt-1 flex items-center gap-1 rounded px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent disabled:opacity-50"
            >
              <Wand2 className="h-3 w-3" />
              {isGenerating
                ? t("codex.detail.generating")
                : t("codex.detail.generateAiSummary")}
            </button>
          )}
      </div>

      {/* Content (TipTap) */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="block text-xs font-medium">
            {t("codex.detail.contentLabel")}
          </label>
          <button
            type="button"
            onClick={() =>
              openEditorDocument(
                {
                  target: {
                    kind: "codex",
                    documentId: entry.id,
                    phaseId: isPreviewMode ? previewPhaseId : undefined,
                  },
                  mode: "pinned",
                  revealEditor: true,
                  focusEditor: false,
                  syncSceneContext: false,
                },
                defaultEditorNavigationPorts,
              )
            }
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
            title={t("codex.detail.openInEditor")}
          >
            <ExternalLink className="h-3 w-3" />
            {t("codex.detail.openInEditor")}
          </button>
        </div>
        {openInCentralTab && (
          <p
            role="status"
            data-testid="codex-body-center-notice"
            className="mb-1 text-[11px] text-muted-foreground"
          >
            {t("codex.detail.bodyOpenInCentralEditor")}
          </p>
        )}
        {/* フェーズによるcontentOverrideがある場合は左ボーダーで強調 */}
        <div
          hidden={bodyHidden}
          data-codex-phase-content={
            isActivePhaseContentMode || isPreviewMode || undefined
          }
          className={
            isActivePhaseContentMode || contentExternalContent != null
              ? "border-l-2 border-primary pl-2"
              : ""
          }
        >
          <CodexContentEditor
            key={contentEditorKey}
            content={contentForEditor}
            onContentChange={isPreviewMode ? () => {} : handleContentChange}
            entryId={contentEntryId}
            projectId={entry.projectId}
            liveDocumentKey={contentLiveDocumentKey}
            onExternalSync={contentExternalSync}
            externalContent={contentExternalContent}
            readOnly={readOnly || isPreviewMode || bodyReadOnly}
            writeBlocked={bodyWriteBlocked}
            centerClaimEntryId={entry.id}
          />
        </div>

        {/* アクティブフェーズがcontentを上書き中: Base contentを折りたたみ表示 */}
        {isActivePhaseContentMode && (
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setShowBaseContent((v) => !v)}
              className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {showBaseContent ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              {t("codex.detail.showBaseContent")}
            </button>
            {showBaseContent && (
              <div className="mt-1 rounded-md border border-input bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground">
                {emptyContent ? (
                  <span className="italic">{t("codex.detail.empty")}</span>
                ) : (
                  extractPlainText(entry.content ?? "{}")
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Custom Details */}
      <DetailsSection
        entry={entry}
        activePhase={
          !isPreviewMode && activePhase
            ? {
                id: activePhase.id,
                label: activePhase.label,
                version: activePhase.version,
              }
            : null
        }
        activeResolvedDetailValues={activeResolvedDetailValues}
        previewDetailValues={
          isPreviewMode
            ? (previewResolvedState?.detailValues ?? new Map())
            : null
        }
      />
    </div>
  );
}
