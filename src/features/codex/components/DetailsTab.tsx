import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, ExternalLink, Wand2 } from "lucide-react";
import type { CodexEntry } from "../api";
import { SummaryField } from "./SummaryField";
import { isEditableSummaryDraft, type SummaryDraft } from "./summaryDraft";
import {
  summaryDisplay,
  summaryLF,
  summaryPlainOrNull,
} from "@/../electron/shared/summaryDocument";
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
import {
  returnedWrittenVersionOf,
  writtenVersionOf,
} from "@/features/codex/writtenVersion";
import { getPhase, type CodexEntryPhase } from "../phaseApi";
import { PhaseCopyHint, PhaseCopyNotice } from "./PhaseCopyNotice";
import { usePhaseCopyGate } from "./usePhaseCopyGate";
import { usePhaseStore } from "../phaseStore";
import { useCodexStore } from "../codexStore";
import { isEntryExclusionPending, isEntryUnverified } from "../entryExclusion";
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
  canSavePhaseDraft,
  deferPhaseCopy,
  rejectPhaseDraft,
  requestPhaseChoice,
  settlePhaseDraft,
  usePhaseDraftRestore,
  type PhaseDraft,
  type PhaseDraftField,
} from "./phaseDraftRestore";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import {
  createEditorInstanceId,
  type DocumentKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
  isDraftConflict,
  registerExternalWriteTarget,
  type ExternalEditConflict,
} from "@/features/concurrency/externalWriteStore";
import { holdConflict } from "@/features/concurrency/keepConflictHold";
import { useCompositionActivity } from "@/hooks/useCompositionActivity";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import { useDropPhaseDraftConflicts } from "@/features/concurrency/useDetailDraftConflict";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";
import { rootCause } from "@/lib/debugLog";
import type { QuiescenceProviderFlushOptions } from "@/lib/quiescenceProviders";
import type { TimelapseDocumentRef } from "@/features/timelapse/documentCoverage";

type PhaseConflict = ExternalEditConflict & {
  documentKey: DetailDraftSource & { kind: "codex"; phaseId: string };
};

function phaseConflicts(conflicts: ExternalEditConflict[], entryId: string) {
  return conflicts.filter((conflict): conflict is PhaseConflict => {
    const key = conflict.documentKey;
    return key?.kind === "codex" && key.id === entryId && key.phaseId !== null;
  });
}

function hasSaveableDraft(drafts: Map<string, PhaseDraft>) {
  return [...drafts.values()].some(canSavePhaseDraft);
}

interface DetailsTabProps {
  entry: CodexEntry;
  summaryOwner: SynopsisContentOwner;
  draftContextModeRef: React.RefObject<string>;
  /** Base の下書き。表示の平文はこの中で作る。 */
  summary: SummaryDraft;
  summaryReloadToken?: number;
  /** 表示中の概要を読み出した行が空の文書だったか。 */
  summaryFromBlankDoc?: boolean;
  onSummaryChange: (value: SummaryDraft) => void;
  onSummaryReadState?: (draft: SummaryDraft, readable: boolean) => void;
  prepareSummaryGeneration?: (canUseEntry: () => boolean) => {
    canSend: () => boolean;
    receive: (generated: string) => void;
  } | null;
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
  summary: summaryDraft,
  summaryReloadToken,
  summaryFromBlankDoc,
  onSummaryChange,
  onSummaryReadState,
  prepareSummaryGeneration,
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
  const summary = summaryDisplay(summaryDraft);
  const readableRef = useRef(false);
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
    const values = new Map<
      string,
      { value: string | null; source: CodexEntryPhase }
    >();
    for (const phase of currentPhaseResolution.applicablePhases) {
      for (const override of detailOverrides[phase.id] ?? []) {
        values.set(override.definitionId, {
          value: override.value ?? null,
          source: phase,
        });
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
  const phaseBasesRef = useRef<Partial<Record<PhaseDraftField, string | null>>>(
    {},
  );
  const phaseWriteTailsRef = useRef(new Map<string, Promise<void>>());
  const phaseQueuedWritesRef = useRef(new Map<string, number>());
  const phaseEditorInstanceIdRef = useRef(createEditorInstanceId("phase-mini"));
  const pendingPhaseSummariesRef = useRef(new Map<string, PhaseDraft>());
  const pendingPhaseContentsRef = useRef(new Map<string, PhaseDraft>());
  const phaseRetiredRef = useRef(false);
  const reloadsRef = useRef(new Map<string, { explicit: boolean }>());
  const [reloadPending, setReloadPending] = useState(false);
  /** 保持の実行中の時期（時期 id → 重なる保持の数）。出し直しの effect はこの時期を飛ばす。 */
  const keepingPhaseIdsRef = useRef(new Map<string, number>());
  /** 保持が終わるたびに進める。出し直しの effect を、保持の終わりにもう一度走らせる。 */
  const [keepSettled, setKeepSettled] = useState(0);
  const activePhaseId = isActivePhaseContentMode
    ? (activePhase?.id ?? null)
    : null;
  const summarySource = activePhaseEditState?.summarySource;
  const contentSource = activePhaseEditState?.contentSource;
  const inheritedSummary =
    summarySource?.id === activePhaseId ? null : summarySource?.summaryOverride;
  const inheritedContent =
    contentSource?.id === activePhaseId ? null : contentSource?.contentOverride;
  const summaryGate = usePhaseCopyGate(
    activePhaseId,
    summarySource,
    activePhaseId
      ? pendingPhaseSummariesRef.current.get(activePhaseId)
      : undefined,
    readOnly || reloadPending,
  );
  const contentGate = usePhaseCopyGate(
    activePhaseId,
    contentSource,
    activePhaseId
      ? pendingPhaseContentsRef.current.get(activePhaseId)
      : undefined,
    readOnly || reloadPending || bodyHidden || bodyReadOnly || bodyWriteBlocked,
  );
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
  const conflicts = useExternalWriteStore((state) => state.conflicts);
  const found = phaseConflicts(conflicts, entry.id);
  // ほかの Phase が先頭になっても未解決の下書きの帯は閉じない。
  const entryPhaseConflict =
    found.find((conflict) => !isDraftConflict(conflict)) ?? found[0];
  const phaseSessionId =
    entryPhaseConflict?.documentKey.phaseId ?? activePhaseId;
  const draftConflict = found.find(
    (c) => c.documentKey.phaseId === phaseSessionId && isDraftConflict(c),
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLTextAreaElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const readComposition = useCompositionActivity(rootRef);
  const [composing, setComposing] = useState(false);
  useDropPhaseDraftConflicts(entry.id);
  const hasEntryPhaseConflict = entryPhaseConflict !== undefined;

  const documentKeyForPhase = useCallback(
    (phaseId: string): DetailDraftSource => ({
      kind: "codex",
      id: entry.id,
      phaseId,
    }),
    [entry.id],
  );

  useLayoutEffect(() => {
    const dispose = phases?.map(({ id }) =>
      registerExternalWriteTarget(documentKeyForPhase(id)),
    );
    return () => dispose?.forEach((close) => close());
  }, [documentKeyForPhase, phases]);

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

  const persistPhasePatch = useCallback(
    (
      phaseId: string,
      field: PhaseDraftField,
      draft: PhaseDraft,
      context?: QuiescenceProviderFlushOptions,
    ) => {
      const drafts =
        field === "summary"
          ? pendingPhaseSummariesRef.current
          : pendingPhaseContentsRef.current;
      // 待機・照合中の打ち直しは新しい予約へ。送出後の追記は settlePhaseDraft が残す。
      const snapshot = { ...draft };
      const data =
        field === "summary"
          ? { summaryOverride: snapshot.value }
          : { contentOverride: snapshot.value };
      const view = {
        documentKey: documentKeyForPhase(phaseId),
        entryId: entry.id,
        isRetired: () => phaseRetiredRef.current,
        isCurrent: () =>
          drafts.get(phaseId) === draft &&
          draft.reservation === snapshot.reservation &&
          canSavePhaseDraft(draft),
      };
      phaseQueuedWritesRef.current.set(
        phaseId,
        (phaseQueuedWritesRef.current.get(phaseId) ?? 0) + 1,
      );
      const prior =
        phaseWriteTailsRef.current.get(phaseId) ?? Promise.resolve();
      const run = prior
        .catch(() => {})
        .then(async () => {
          let failureCause: unknown;
          const historyVersion = () =>
            usePhaseStore
              .getState()
              .phasesByEntry[entry.id]?.find((phase) => phase.id === phaseId)
              ?.version ?? -1;
          const attempt = async () => {
            if (!view.isCurrent()) return;
            const baseVersion = await assertPhaseStillBased(
              field,
              phaseId,
              snapshot,
              view,
            );
            if (baseVersion === undefined || !view.isCurrent()) return;
            // store は Undo の元を一覧から取る。古い段と外の保存をつながない。
            // 一覧が先なら、送る版を替えずに書込み側の照合に任せる。
            if (historyVersion() < baseVersion) {
              await loadPhasesForEntry(entry.id);
              if (!view.isCurrent()) return;
              if (historyVersion() < baseVersion) {
                toast.error(t("phase.updateFailed"));
                throw new AlreadyNotifiedSaveError(
                  `phase history unavailable: ${phaseId}`,
                );
              }
            }
            let conflict = false;
            const updated = await updatePhase(phaseId, data, {
              baseVersion,
              callerNotifiesConflict: true,
              ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
              onFailure: (cause) => {
                failureCause = cause;
              },
              onConflict: () => {
                conflict = true;
              },
            });
            return { updated, baseVersion, conflict };
          };
          let result = await attempt();
          if (result?.conflict) result = await attempt();
          if (!result || (result.conflict && !view.isCurrent())) return;
          const { updated, baseVersion, conflict } = result;
          if (!updated) {
            if (conflict) rejectPhaseDraft(phaseId, view);
            throw new AlreadyNotifiedSaveError(
              `phase save not persisted: ${phaseId}`,
              { cause: failureCause },
            );
          }
          // 読み直した版は間の外の書込みを含みうる。この書込みが作った版を持つ。
          const written = writtenVersionOf(updated);
          // 概要は、書込みの版が読み直した行と合わなければ土台を不明にする（次の照合は帯を出す）。
          const nextBase =
            field === "summary" &&
            (returnedWrittenVersionOf(updated) === undefined ||
              returnedWrittenVersionOf(updated) !== updated.version)
              ? undefined
              : field === "summary"
                ? updated.summaryOverride
                : snapshot.value;
          if (
            drafts.get(phaseId) === draft &&
            shownPhaseIdRef.current === phaseId
          ) {
            phaseBasesRef.current[field] = nextBase;
          }
          settlePhaseDraft(drafts, phaseId, draft, snapshot, nextBase);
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
    [documentKeyForPhase, entry.id, loadPhasesForEntry, t, updatePhase],
  );

  // 平文に戻すのは Phase の保存値だけ。継承した Base の prop や下書きはそのまま出す。
  const phaseSummary = useMemo(
    () => summaryPlainOrNull(activePhaseEditState?.summary ?? null) ?? summary,
    [activePhaseEditState?.summary, summary],
  );
  const [phaseSummaryLocal, setPhaseSummaryLocal] = useState(phaseSummary);
  const [summaryRestore, setSummaryRestore] = useState(0);
  // 表示と出所を入力前に一緒に替える。保存中の欄はその下書きが表示の持ち主。
  useLayoutEffect(() => {
    // 同じ ID の一覧更新では、表示していない値を打ち始めの土台にしない。
    if (activePhase && activePhaseId) {
      phaseBasesRef.current.summary = activePhase.summaryOverride;
    }
    // 保存できていない下書きがある phase は、保存先でなく下書きを出す。
    setPhaseSummaryLocal(
      (activePhase &&
        pendingPhaseSummariesRef.current.get(activePhase.id)?.value) ??
        phaseSummary,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePhase?.id, activePhaseId, summarySource?.id, inheritedSummary]);

  const displayedBodyPhase = useRef<string | null>(null);
  useLayoutEffect(() => {
    const samePhase = displayedBodyPhase.current === activePhaseId;
    displayedBodyPhase.current = activePhaseId;
    if (!activePhase || !activePhaseId) return;
    const stored = activePhase.contentOverride;
    // 切替時は既に別の編集器。自分の初回保存でも入力中の位置と履歴は保つ。
    if (
      samePhase &&
      !pendingPhaseContentsRef.current.has(activePhaseId) &&
      (stored === null || stored !== phaseBasesRef.current.content)
    ) {
      setPhaseContentReloadToken((token) => token + 1);
    }
    phaseBasesRef.current.content = stored;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePhaseId, contentSource?.id, inheritedContent]);

  // 中央を閉じて読み直した時も、表示を差し替える欄だけ土台を替える。
  useEffect(() => {
    if (!bodyReloadToken || !activePhase || !activePhaseId) return;
    phaseBasesRef.current.content = activePhase.contentOverride;
    if (pendingPhaseSummariesRef.current.has(activePhaseId)) return;
    phaseBasesRef.current.summary = activePhase.summaryOverride;
    setPhaseSummaryLocal(phaseSummary);
    // intentional: only when the body was re-read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyReloadToken]);

  const phaseRetireOptions = {
    onActivate: () => {
      phaseRetiredRef.current = false;
    },
    onRetire: () => {
      phaseRetiredRef.current = true;
      reloadsRef.current.clear();
    },
  };
  const requirePhaseFollowUp = useCallback(
    (draft: PhaseDraft) => {
      if (draft.needsChoice) {
        throw new AlreadyNotifiedSaveError("Phase reload unresolved");
      }
      if (draft.reservation?.scheduled === false) {
        toast.error(t("phase.updateFailed"));
        throw new AlreadyNotifiedSaveError("Phase save not queued");
      }
    },
    [t],
  );
  const savePhaseDrafts = async (
    field: PhaseDraftField,
    context?: QuiescenceProviderFlushOptions,
  ) => {
    const drafts =
      field === "summary"
        ? pendingPhaseSummariesRef.current
        : pendingPhaseContentsRef.current;
    // 同じ巡回の前の Phase を待つ間に、後ろの予約が替わることもある。
    const pending = Array.from(
      drafts,
      ([id, draft]) => [id, draft, draft.reservation] as const,
    );
    for (const [id, draft, reservation] of pending) {
      if (
        drafts.get(id) !== draft ||
        draft.reservation !== reservation ||
        !canSavePhaseDraft(draft)
      ) {
        continue;
      }
      const saved = await persistPhasePatch(id, field, draft, context);
      clearPhaseDirtyIfSettled(id);
      if (saved && field === "content") onBodySaved?.();
    }
    // 破棄未確定・追従予約の拒否を AutoSave の成功にしない。
    for (const draft of drafts.values()) {
      if (draft.copyChoice !== "pending") requirePhaseFollowUp(draft);
    }
  };
  const phaseSummaryAutoSave = useAutoSave(
    (context) => savePhaseDrafts("summary", context),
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

  // 概要と本文は別のタイマーから同じ Phase の直列処理へ入る。
  const phaseContentAutoSave = useAutoSave(
    (context) => savePhaseDrafts("content", context),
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
    if (hasEntryPhaseConflict || reloadPending) {
      pausePhaseSummarySave();
      pausePhaseContentSave();
    } else {
      resumePhaseSummarySave();
      resumePhaseContentSave();
    }
  }, [
    hasEntryPhaseConflict,
    reloadPending,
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
        needsCopyChoice: summaryGate.needsCopyChoice,
        autoSave: phaseSummaryAutoSave,
        canRestore: () => !readOnly && !reloadsRef.current.has(activePhaseId!),
        show: (value) => {
          setPhaseSummaryLocal(value);
          setSummaryRestore((token) => token + 1);
        },
      },
      content: {
        drafts: pendingPhaseContentsRef.current,
        needsCopyChoice: contentGate.needsCopyChoice,
        autoSave: phaseContentAutoSave,
        // 中央が本文を持つ間は戻さない。
        canRestore: () =>
          !readOnly &&
          !reloadsRef.current.has(activePhaseId!) &&
          !bodyWriteBlocked &&
          !isCenterBodyClaimed("codex", entry.id),
        show: () => setPhaseContentReloadToken((token) => token + 1),
      },
    },
    markDirty: markPhaseDirty,
    clearDirtyIfSettled: clearPhaseDirtyIfSettled,
  });

  const phaseBinding = (phaseId: string, allowMissing = false) => {
    const phaseState = usePhaseStore.getState();
    const latest = phaseState.phasesByEntry[entry.id]?.find(
      (phase) => phase.id === phaseId,
    );
    if (!latest) {
      if (allowMissing) {
        return { latest: null, summaryValue: "" };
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
      summaryValue:
        editState?.targetPhase?.id === phaseId
          ? (summaryPlainOrNull(editState.summary) ?? summary)
          : (summaryPlainOrNull(latest.summaryOverride) ?? ""),
    };
  };
  const bindingRef = useRef(phaseBinding);
  bindingRef.current = phaseBinding;
  const refreshPhaseBinding = useCallback(
    async (phaseId: string) => {
      await phaseWriteTailsRef.current.get(phaseId);
      await loadPhasesForEntry(entry.id);
    },
    [entry.id, loadPhasesForEntry],
  );

  const stopPhaseDrafts = useCallback((id: string) => {
    for (const drafts of [
      pendingPhaseSummariesRef.current,
      pendingPhaseContentsRef.current,
    ]) {
      const pending = drafts.get(id);
      if (pending) {
        pending.needsChoice = true;
        delete pending.reservation;
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    let listReload: "queued" | "covered" | undefined;
    // 合図が届いた時の衝突を控える。中央が帯を外しても、選択した読取りは続ける。
    const unsubscribe = useExternalWriteStore.subscribe((state, previous) => {
      if (state.reloadNonce === previous.reloadNonce) return;
      const changed = (key: DocumentKey) => {
        const encoded = externalDocumentStateKey(key);
        return (
          state.reloadNonce[encoded] > (previous.reloadNonce[encoded] ?? 0)
        );
      };
      const conflicts = phaseConflicts(state.conflicts, entry.id);
      const selected = conflicts.find((c) => changed(c.documentKey));
      const key = selected?.documentKey ?? activePhaseDocumentKey;
      const id = key?.kind === "codex" && changed(key) ? key.phaseId : null;
      // プレビュー・継承元は一覧から表示する。全文書への合図でも一覧は一度だけ読む。
      const rows = usePhaseStore.getState().phasesByEntry[entry.id];
      if (
        !listReload &&
        (id || rows?.some((phase) => changed(documentKeyForPhase(phase.id))))
      ) {
        listReload = "queued";
        queueMicrotask(() => {
          if (active && listReload === "queued")
            void loadPhasesForEntry(entry.id);
          listReload = undefined;
        });
      }
      if (!id) return;
      listReload = "covered"; // 下の refreshPhaseBinding が一覧を読む。
      const explicit = !!selected;
      const reloads = reloadsRef.current;
      if (!explicit && reloads.get(id)?.explicit) return;
      const reload = { explicit };
      reloads.set(id, reload);
      const current = () => reloads.get(id) === reload && (explicit || active);
      const original = conflicts.filter(
        (c) =>
          c.documentKey.phaseId === id &&
          (c === selected || isDraftConflict(c)),
      );
      const summaries = pendingPhaseSummariesRef.current;
      const contents = pendingPhaseContentsRef.current;
      if (explicit) {
        stopPhaseDrafts(id);
        // 先頭の競合で消費した予約と、入力時に拒まれた予約を欄ごとに戻す。
        if (hasSaveableDraft(summaries)) schedulePhaseSummarySave();
        if (hasSaveableDraft(contents)) schedulePhaseContentSave();
        setReloadPending(true);
      }
      const generation = readComposition().generation;
      const hasDraft = () => summaries.has(id) || contents.has(id);
      const verify = hasDraft();
      void (async () => {
        try {
          await refreshPhaseBinding(id);
          if (!current()) return;
          // 一覧の失敗は store が吸収する。破棄前に対象行の版または不存在を確かめる。
          const row = verify ? await getPhase(id) : undefined;
          if (!current()) return;
          const { latest, summaryValue } = bindingRef.current(id, true);
          if (verify && row?.version !== latest?.version) {
            toast.error(t("codex.store.loadFailed"));
            return;
          }
          const external = useExternalWriteStore.getState();
          const replaced =
            selected &&
            phaseConflicts(external.conflicts, entry.id).some(
              (c) =>
                c.documentKey.phaseId === id &&
                !original.includes(c) &&
                (!isDraftConflict(selected) || isDraftConflict(c)),
            );
          if (replaced) return;
          // 選択時に予約を外したので、今ある予約は同じ文への打ち直しでも新しい入力。
          const composition = readComposition();
          if (
            composition.isComposing ||
            composition.generation !== generation ||
            summaries.get(id)?.reservation ||
            contents.get(id)?.reservation ||
            (!explicit && hasDraft())
          ) {
            if (!explicit || !hasDraft()) requestPhaseChoice(entry.id, id);
            return;
          }
          summaries.delete(id);
          contents.delete(id);
          if (!summaries.size) cancelPhaseSummarySave();
          if (!contents.size) cancelPhaseContentSave();
          if (latest && shownPhaseIdRef.current === id) {
            phaseBasesRef.current = {
              summary: latest.summaryOverride,
              content: latest.contentOverride,
            };
            setPhaseSummaryLocal(summaryValue);
            setPhaseContentReloadToken((token) => token + 1);
          }
          clearPhaseDirtyIfSettled(id);
          for (const conflict of original) {
            if (useExternalWriteStore.getState().conflicts.includes(conflict)) {
              external.shiftConflict(conflict.documentKey);
            }
          }
        } catch (error) {
          if (current()) {
            toast.error(t("autoSave.failed", { reason: rootCause(error) }));
          }
        } finally {
          if (reloads.get(id) === reload) {
            reloads.delete(id);
            if (explicit) {
              if (hasDraft()) requestPhaseChoice(entry.id, id);
              setReloadPending([...reloads.values()].some((r) => r.explicit));
            }
          }
        }
      })();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [
    activePhaseDocumentKey,
    activeSceneId,
    cancelPhaseContentSave,
    cancelPhaseSummarySave,
    clearPhaseDirtyIfSettled,
    documentKeyForPhase,
    entry.id,
    loadPhasesForEntry,
    readComposition,
    refreshPhaseBinding,
    schedulePhaseContentSave,
    schedulePhaseSummarySave,
    stopPhaseDrafts,
    t,
  ]);

  const keepPhaseMine = useCallback(async () => {
    if (!phaseSessionId) return;
    // 保持より前に選んだ再読み込みだけ失効させ、読取り中の新しい選択は優先する。
    const reloads = reloadsRef.current;
    if (reloads.get(phaseSessionId)?.explicit) {
      reloads.delete(phaseSessionId);
      setReloadPending([...reloads.values()].some((r) => r.explicit));
    }
    const held = holdConflict(documentKeyForPhase(phaseSessionId));
    await refreshPhaseBinding(phaseSessionId);
    await held.confirmRead();
    if (reloads.get(phaseSessionId)?.explicit) {
      throw new AlreadyNotifiedSaveError("Phase reload pending");
    }
    const { latest, summaryValue } = bindingRef.current(phaseSessionId);
    if (!latest) return;
    // 保持で選んだ値と、変更の有無を判定する元の土台は分けておく。
    for (const [drafts, keptBase] of [
      [pendingPhaseSummariesRef.current, latest.summaryOverride],
      [pendingPhaseContentsRef.current, latest.contentOverride],
    ] as const) {
      const draft = drafts.get(phaseSessionId);
      if (!draft) continue;
      delete draft.needsChoice;
      const sameAsBase =
        drafts === pendingPhaseSummariesRef.current
          ? typeof draft.base === "string" &&
            summaryDisplay(draft.base) === summaryLF(draft.value)
          : draft.value === draft.base;
      if (draft.copyChoice !== "pending" && sameAsBase && !draft.retyped) {
        drafts.delete(phaseSessionId);
      } else {
        draft.keptBase = keptBase;
      }
    }
    const summaryDraft = pendingPhaseSummariesRef.current.get(phaseSessionId);
    // ほかの欄は読み直した値を表示する。古い表示に打ち足すと、外の値が消える。
    if (shownPhaseIdRef.current === phaseSessionId) {
      if (!summaryDraft) {
        phaseBasesRef.current.summary = latest.summaryOverride;
        setPhaseSummaryLocal(summaryValue);
      }
      if (
        !bodyWriteBlocked &&
        !pendingPhaseContentsRef.current.has(phaseSessionId)
      ) {
        phaseBasesRef.current.content = latest.contentOverride;
        setPhaseContentReloadToken((token) => token + 1);
      }
    }
    clearPhaseDirtyIfSettled(phaseSessionId);
    if (bodyWriteBlocked) {
      const pending = pendingPhaseSummariesRef.current;
      const checkHandoff = async (bodyUnchanged = true) => {
        const row = bodyUnchanged ? await getPhase(phaseSessionId) : undefined;
        if (
          (pending.has(phaseSessionId) &&
            pending.get(phaseSessionId)?.copyChoice !== "pending") ||
          row?.entryId !== entry.id ||
          row.contentOverride !== latest.contentOverride
        ) {
          if (phaseRetiredRef.current) toast.error(t("phase.editConflict"));
          throw new AlreadyNotifiedSaveError("Phase keep needs another choice");
        }
      };
      // 中央は本文を照合せず版を取り直す。保持後の変更があれば渡さない。
      if (summaryDraft && canSavePhaseDraft(summaryDraft)) {
        const saved = await persistPhasePatch(
          phaseSessionId,
          "summary",
          summaryDraft,
        );
        if (pending.get(phaseSessionId) === summaryDraft)
          requirePhaseFollowUp(summaryDraft);
        if (pending.size === 0) cancelPhaseSummarySave();
        clearPhaseDirtyIfSettled(phaseSessionId);
        await checkHandoff(saved?.contentOverride === latest.contentOverride);
      }
      // 概要の保存を待つ間に、帯の出ない書込みが通り過ぎた可能性がある。
      const waiting = pending.get(phaseSessionId);
      await held.confirmRead();
      if (pending.get(phaseSessionId) !== waiting) {
        throw new AlreadyNotifiedSaveError("Phase keep needs another choice");
      }
      const needsBodyChoice = await keepMineInStandaloneEditor(
        documentKeyForPhase(phaseSessionId),
        !!draftConflict,
      );
      // 中央が版を読む間の変更でも、共有の帯を外して本文の保存を再開しない。
      if (!draftConflict) await checkHandoff();
      return needsBodyChoice;
    }
    if (summaryDraft && canSavePhaseDraft(summaryDraft)) {
      summaryDraft.reservation = { scheduled: schedulePhaseSummarySave() };
    }
    const contentDraft = pendingPhaseContentsRef.current.get(phaseSessionId);
    if (contentDraft && canSavePhaseDraft(contentDraft)) {
      contentDraft.reservation = { scheduled: schedulePhaseContentSave() };
    }
  }, [
    bodyWriteBlocked,
    cancelPhaseSummarySave,
    clearPhaseDirtyIfSettled,
    draftConflict,
    entry.id,
    persistPhasePatch,
    documentKeyForPhase,
    phaseSessionId,
    refreshPhaseBinding,
    requirePhaseFollowUp,
    schedulePhaseContentSave,
    schedulePhaseSummarySave,
    t,
  ]);

  // 保持の実行中は、下の出し直しの effect が時期の帯を足さない。保持が終わった後に、
  // 残った下書きの帯を戻すため、effect を走らせ直す（keepSettled）。
  const handlePhaseKeepMine = useCallback(async () => {
    if (!phaseSessionId) return;
    const keeping = keepingPhaseIdsRef.current;
    keeping.set(phaseSessionId, (keeping.get(phaseSessionId) ?? 0) + 1);
    try {
      return await keepPhaseMine();
    } finally {
      const left = (keeping.get(phaseSessionId) ?? 1) - 1;
      if (left > 0) keeping.set(phaseSessionId, left);
      else keeping.delete(phaseSessionId);
      setKeepSettled((count) => count + 1);
    }
  }, [keepPhaseMine, phaseSessionId]);

  // 古い欄の保持が後から終わると、選び直し待ちの帯まで外れる。帯がなければ出し直す。
  useEffect(() => {
    if (reloadPending || phaseRetiredRef.current) return;
    for (const drafts of [
      pendingPhaseSummariesRef.current,
      pendingPhaseContentsRef.current,
    ]) {
      for (const [id, draft] of drafts) {
        // 保持の実行中の時期は飛ばす。保持が終わった時に、keepSettled で走り直す。
        if (keepingPhaseIdsRef.current.has(id)) continue;
        // 一覧から消えた時期は出し直さない。既定の読取りは投げるので、無い時期を許す。
        if (
          draft.needsChoice &&
          bindingRef.current(id, true).latest &&
          !phaseConflicts(conflicts, entry.id).some(
            (conflict) => conflict.documentKey.phaseId === id,
          )
        ) {
          requestPhaseChoice(entry.id, id);
        }
      }
    }
  }, [conflicts, entry.id, keepSettled, reloadPending]);

  // Base contentを表示の折りたたみ状態
  const [showBaseContent, setShowBaseContent] = useState(false);

  // プレビューsummary（プレビューモードのみ）
  const baseSummary = summary;
  const summaryEmpty = summary === "" && !summaryFromBlankDoc;
  const previewSummary =
    isPreviewMode && previewResolvedState != null
      ? previewResolvedState.summary
      : null;
  const hasPreviewSummary =
    previewSummary != null &&
    summaryLF(previewSummary) !== summaryLF(baseSummary);

  // Contentエディタのkeyとinitial content
  // - activePhaseContentMode: フェーズのcontentOverrideで初期化、フェーズ変更時に再マウント
  // - previewMode: ベースcontentで初期化、externalContentでオーバーライド
  // - base: entry.content
  const contentEditorKey = `${
    isActivePhaseContentMode
      ? `phase-${activePhase?.id ?? "none"}-${phaseContentReloadToken}-${contentGate.locked}`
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

  const editPhase = (
    phaseId: string,
    field: PhaseDraftField,
    value: string,
    choice?: "copy" | "empty",
  ) => {
    markPhaseDirty(phaseId);
    markPhaseEdited(field, phaseId);
    const [drafts, schedule] =
      field === "summary"
        ? [pendingPhaseSummariesRef.current, schedulePhaseSummarySave]
        : [pendingPhaseContentsRef.current, schedulePhaseContentSave];
    let draft = drafts.get(phaseId);
    if (draft) {
      draft.value = value;
      // 打って土台へ戻した欄も、打ち直しとして数える。
      const sameAsBase =
        field === "summary"
          ? typeof draft.base === "string" &&
            summaryDisplay(draft.base) === summaryLF(value)
          : value === draft.base;
      if (sameAsBase) draft.retyped = true;
    } else {
      const base = phaseBasesRef.current[field];
      const sameAsBase =
        field === "summary"
          ? typeof base === "string" &&
            summaryDisplay(base) === summaryLF(value)
          : value === base;
      draft = {
        value,
        base,
        ...(sameAsBase ? { retyped: true } : {}),
        copyChoice: choice ?? "notRequired",
      };
      drafts.set(phaseId, draft);
    }
    if (choice) draft.copyChoice = choice;
    if (reloadsRef.current.get(phaseId)?.explicit) draft.needsChoice = true;
    // 帯の出ている間に打った下書きは、閉じ直しても次の選択まで送らない（保持の実行中は保持が勝つ）。
    const draftBanded = phaseConflicts(
      useExternalWriteStore.getState().conflicts,
      entry.id,
    ).some((c) => c.documentKey.phaseId === phaseId && isDraftConflict(c));
    if (draftBanded && !keepingPhaseIdsRef.current.has(phaseId))
      draft.needsChoice = true;
    draft.edits = (draft.edits ?? 0) + 1;
    draft.reservation = { scheduled: schedule() };
  };

  const choosing = summaryGate.open
    ? "summary"
    : contentGate.open
      ? "content"
      : null;
  const chooseCopy = (choice: "copy" | "empty" | "cancel") => {
    summaryGate.close();
    contentGate.close();
    if (!activePhaseId || !choosing || choice === "cancel") return;
    const isSummary = choosing === "summary";
    if (!isSummary && isCenterBodyClaimed("codex", entry.id)) return;
    const pending = (
      isSummary ? pendingPhaseSummariesRef : pendingPhaseContentsRef
    ).current.get(activePhaseId);
    if (pending && choice === "empty") {
      deferPhaseCopy(entry.id, activePhaseId, choosing, pending);
    }
    const seed = isSummary ? phaseSummaryLocal : contentForEditor;
    const value = choice === "copy" ? seed : isSummary ? "" : "{}";
    if (isSummary) setPhaseSummaryLocal(value);
    editPhase(activePhaseId, choosing, value, choice);
    return () => {
      if (shownPhaseIdRef.current !== activePhaseId) return;
      if (isSummary) summaryRef.current?.focus();
      else
        contentRef.current
          ?.querySelector<HTMLElement>("[contenteditable=true]")
          ?.focus();
    };
  };

  const handlePhaseSummaryChange = (value: string) => {
    if (!isActivePhaseSummaryMode || !activePhase || summaryGate.locked) return;
    setPhaseSummaryLocal(value);
    editPhase(activePhase.id, "summary", value);
  };

  // Content変更ハンドラ
  const handleContentChange = (
    newContent: string,
    timelapseDocument?: TimelapseDocumentRef,
  ) => {
    if (isPreviewMode || contentGate.locked) return;
    if (isActivePhaseContentMode && activePhase) {
      editPhase(activePhase.id, "content", newContent);
    } else {
      onContentChange(newContent, timelapseDocument);
    }
  };

  // ContentエディタのentryId（フェーズ/プレビューモード時はsceneContentStore連携を無効化）
  const contentEntryId =
    isActivePhaseContentMode || isPreviewMode ? undefined : entry.id;

  const handlePhaseExternalSync = useCallback(
    (content: string) => {
      if (!activePhaseId) return;
      // 中央が送った本文は中央が保存する。以後の打ち始めは受け取った本文から。
      phaseBasesRef.current.content = content;
      pendingPhaseContentsRef.current.delete(activePhaseId);
      clearPhaseDirtyIfSettled(activePhaseId);
    },
    [activePhaseId, clearPhaseDirtyIfSettled],
  );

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
    <div
      ref={rootRef}
      className="space-y-3"
      onCompositionStartCapture={() => setComposing(true)}
      onCompositionEndCapture={() => setComposing(false)}
    >
      {choosing && !composing && <PhaseCopyNotice onChoose={chooseCopy} />}
      {phaseSessionId && (
        <ExternalEditConflictBanner
          nodeId={entry.id}
          documentKey={
            entryPhaseConflict?.documentKey ?? activePhaseDocumentKey
          }
          editorInstanceId={phaseEditorInstanceIdRef.current}
          // 共有の帯で保持を選んだ時も、下書きの衝突を残さない。
          onKeepMine={async () => {
            const needsBodyChoice = await handlePhaseKeepMine();
            if (draftConflict)
              useExternalWriteStore
                .getState()
                .shiftConflict(draftConflict.documentKey);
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
          onReload={() => stopPhaseDrafts(phaseSessionId)}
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
              <p className="mt-0.5 whitespace-pre-wrap text-[11px] text-muted-foreground">
                Base: {baseSummary}
              </p>
            )}
          </div>
        ) : isActivePhaseSummaryMode ? (
          // アクティブフェーズがsummaryを上書き中: フェーズ値を編集可能表示
          <div className="border-l-2 border-primary pl-2">
            {summaryGate.events && <PhaseCopyHint onClick={summaryGate.ask} />}
            <textarea
              ref={summaryRef}
              data-testid="codex-phase-summary"
              key={`${activePhaseId}:${summaryGate.locked}:${summaryRestore}`}
              {...summaryGate.events}
              readOnly={readOnly || summaryGate.locked}
              value={phaseSummaryLocal}
              onChange={(e) => handlePhaseSummaryChange(e.target.value)}
              rows={3}
              className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm"
              placeholder={t("codex.detail.phaseSummaryPlaceholder")}
            />
            {baseSummary && (
              <p className="mt-0.5 whitespace-pre-wrap text-[11px] text-muted-foreground">
                Base: {baseSummary}
              </p>
            )}
          </div>
        ) : (
          <SummaryField
            testId="codex-detail-summary"
            value={summaryDraft}
            reloadToken={summaryReloadToken}
            onChange={onSummaryChange}
            onReadState={(readable) => {
              readableRef.current = readable;
              onSummaryReadState?.(summaryDraft, readable);
            }}
            readOnly={readOnly || isPreviewMode}
            rows={3}
            ariaLabel={t("codex.detail.summaryLabel")}
            placeholder="Short description..."
          />
        )}
        {/* S5: hint when summary is empty but content exists */}
        {summaryEmpty &&
          !emptyContent &&
          !isActivePhaseSummaryMode &&
          !isPreviewMode && (
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t("codex.detail.summaryHint")}
            </p>
          )}
        {/* M4: AI auto-generate button */}
        {!hideGenerateSummary &&
          summaryEmpty &&
          !emptyContent &&
          !isActivePhaseSummaryMode &&
          !isPreviewMode && (
            <button
              type="button"
              data-testid="codex-generate-summary"
              disabled={isGenerating || readOnly}
              onClick={async () => {
                if (
                  readOnly ||
                  !prepareSummaryGeneration ||
                  !readableRef.current ||
                  !isEditableSummaryDraft(summaryDraft)
                )
                  return;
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
                const request = prepareSummaryGeneration(() => {
                  const state = useCodexStore.getState();
                  return (
                    !isEntryExclusionPending(entry.id) &&
                    !isEntryUnverified(entry.id) &&
                    state.completionTargets.some(
                      (row) => row.id === entry.id,
                    ) &&
                    !summaryHidden(draftContextModeRef.current, state)
                  );
                });
                if (!request) return;
                setIsGenerating(true);
                try {
                  const plainText = extractPlainText(entry.content ?? "{}");
                  const generated = await generateSynopsisFromContent(
                    entry.name,
                    plainText,
                    summaryOwner,
                    request.canSend,
                  );
                  if (blockIfPolicyOff("bodyWrite")) return;
                  request.receive(generated);
                } catch {
                  if (!blockIfPolicyOff("bodyWrite"))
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
        {contentGate.events && <PhaseCopyHint onClick={contentGate.ask} />}
        <div
          ref={contentRef}
          hidden={bodyHidden}
          {...contentGate.events}
          tabIndex={contentGate.events ? 0 : undefined}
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
            liveDocumentKey={contentGate.locked ? null : contentLiveDocumentKey}
            copyLocked={contentGate.locked}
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
