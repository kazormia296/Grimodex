import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, Sparkles } from "lucide-react";
import {
  useTreeStore,
  getDescendantScenesInOrder,
} from "@/features/tree/treeStore";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";
import {
  getCurrentWorkspaceIdentity,
  isSameWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { isCurrentReviewWorkspace } from "./reviewWorkspace";
import { isJapaneseProjectLanguage } from "@/features/ime/language";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { defaultEditorNavigationPorts } from "@/features/editor/editorNavigationPorts";
import { useWorkspaceStore } from "@/features/workspace/store";
import { captureMutationAuthority } from "@/features/concurrency/mutationAuthority";
import { CodexStructureFoldedDismissals } from "./CodexStructureFoldedDismissals";
import { CodexStructureCarryoverNote } from "./CodexStructureCarryoverNote";
import { CodexStructureExtractionProgress } from "./CodexStructureExtractionProgress";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import {
  hasUnsavedEntityText,
  usePendingEntityDecisions,
} from "./entityReviewEdits";
import { CodexRelationProposalReview } from "./CodexRelationProposalReview";
import { flushRelationDrafts, settleRelationEdits } from "./relationEditQueue";
import { CodexStatePhaseReview } from "./extraction-ui/CodexStatePhaseReview";
import type {
  CodexRelationReviewProposal,
  CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";
import { useCodexStructureExtractionStore } from "./codexStructureExtractionStore";
import {
  applyCodexStructureExtractionReview,
  CodexStructureApplyBlockedError,
  buildCodexStructureCatalogs,
  readCurrentCodexEntries,
  restoreCodexStructureExtractionReview,
  startCodexStructureExtraction,
} from "./codexStructureExtractionApi";
import { useCodexStore } from "./codexStore";
import { listCodexRelations } from "./codexRelationApi";
import { listCodexTypes } from "./typeApi";
import { buildExistingRelationCatalog } from "./extraction/existingRelationMatcher";
import { getNarrativeRuntimePolicy } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi";
import {
  narrativeDomainApplyAllowed,
  narrativeExtractionAllowed,
} from "@/features/narrative-extraction/runtime/narrativeRuntimePolicy";
import type { NativeNarrativeRuntimePolicy } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi";

/** toast に出す提案名。先頭の数件と「+N」に切る（数百件が同時に古くなりうる）。 */
function summarizeNames(names: readonly string[], limit = 5): string {
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} +${names.length - limit}`;
}

/**
 * 承認済みで、適用の対象になっている項目の印（種類と ID）。承認数と同じ一覧・同じ条件で数える。
 * 押した時の印と、待った後の印を比べ、押した時の承認が全部残っているかを見る。
 */
function approvedApplicableKeys(
  projection: CodexStructureExtractionReviewProjection | null,
): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!projection) return keys;
  const collect = (
    kind: string,
    items: readonly {
      readonly proposalId: string;
      readonly status: string;
      readonly applicability: string;
      readonly application?: unknown;
    }[],
  ) => {
    for (const item of items) {
      if (
        item.applicability === "applicable" &&
        item.status === "approved" &&
        !item.application
      ) {
        keys.add(`${kind}:${item.proposalId}`);
      }
    }
  };
  collect("entity", projection.proposals);
  collect("relation", projection.relationProposals);
  collect("detail", projection.baseDetailProposals);
  collect("phase", projection.phaseProposals);
  return keys;
}

/** 関係の内容（端・向き・名前）の印。直し・端の入れ替え・双方向への変更で変わる。 */
function relationContentSignature(item: CodexRelationReviewProposal): string {
  const { subjectEntityId, objectEntityId, relation } = item.proposal.payload;
  return JSON.stringify([
    subjectEntityId,
    objectEntityId,
    relation.directionality,
    relation.forwardLabel,
    relation.inverseLabel,
  ]);
}

/**
 * 押した時に承認されていた関係の、内容の印（関係の提案 ID ごと）。
 * 待った後に、内容が変わって承認が外れたかを見るために使う。
 */
function approvedRelationContents(
  projection: CodexStructureExtractionReviewProjection | null,
): ReadonlyMap<string, string> {
  const contents = new Map<string, string>();
  if (!projection) return contents;
  for (const item of projection.relationProposals) {
    if (
      item.applicability === "applicable" &&
      item.status === "approved" &&
      !item.application
    ) {
      contents.set(item.proposalId, relationContentSignature(item));
    }
  }
  return contents;
}

/**
 * 押した時に承認されていた関係が、待った後に内容を直されて承認が外れた（未確認に戻った）か。
 * 内容の印が変わっていて、まだ承認の対象（applicable）の時だけ真にする。
 * 登録済みになった時は承認し直せないので含めない（別の扱い）。
 */
function approvalLostByEdit(
  pressedContents: ReadonlyMap<string, string>,
  projection: CodexStructureExtractionReviewProjection | null,
  approvedAfterWait: ReadonlySet<string>,
): boolean {
  for (const [proposalId, pressedContent] of pressedContents) {
    if (approvedAfterWait.has(`relation:${proposalId}`)) continue;
    const current = projection?.relationProposals.find(
      (item) => item.proposalId === proposalId,
    );
    if (
      current &&
      current.applicability === "applicable" &&
      current.status === "unreviewed" &&
      relationContentSignature(current) !== pressedContent
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Folder-scoped Codex Structure Extraction dialog
 * (Entity + Relation review → Atomic Commit).
 */
export function CodexStructureExtractDialog({
  open,
  onOpenChange,
  folderId: initialFolderId,
  onRestoreDismissedCandidates,
  dismissedCandidateKeys,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folderId?: string;
  /** 候補画面の却下（見送り）を外す。候補画面の状態の入口を通す（打ち手 3）。 */
  onRestoreDismissedCandidates?: (keys: readonly string[]) => void;
  /** 今の却下集合（候補画面の state）。畳んだ表記の「外しました」の表示に使う。 */
  dismissedCandidateKeys?: ReadonlySet<string>;
}) {
  const nodes = useTreeStore((s) => s.nodes);
  const projection = useCodexStructureExtractionStore((s) => s.projection);
  const clearProjection = useCodexStructureExtractionStore(
    (s) => s.clearProjection,
  );
  const clearIfScopeMismatch = useCodexStructureExtractionStore(
    (s) => s.clearIfScopeMismatch,
  );
  const setProjection = useCodexStructureExtractionStore(
    (s) => s.setProjection,
  );
  const { t } = useTranslation();

  const folders = useMemo(
    () => nodes.filter((node) => node.nodeType === "folder"),
    [nodes],
  );

  const [folderId, setFolderId] = useState(initialFolderId ?? "");
  const [analyzing, setAnalyzing] = useState(false);
  const [applying, setApplying] = useState(false);
  const decidingEntity = usePendingEntityDecisions(
    (pending) => pending.size > 0,
  );
  // タブを離れた後も、先に押した承認から適用中かどうかを確かめられるようにする。
  const applyingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewTab, setReviewTab] = useState<"entity" | "relation" | "states">(
    "entity",
  );
  const [runtimePolicy, setRuntimePolicy] =
    useState<NativeNarrativeRuntimePolicy | null>(null);
  const generationRef = useRef(0);
  // 解析ごとの通し番号。結果の公開は generationRef（閉じる・フォルダの選び直しで進む）で守り、
  // 「解析中」の解除は、より新しい解析が走っていない限り、世代が進んでいても必ず行う
  // （閉じる・フォルダの選び直しの後に古い解析が終わっても、解析の操作が止まったままにならない）。
  const analysisSeqRef = useRef(0);
  // Radix は、閉じたときのフォーカスを DialogTrigger にだけ戻す。この画面は `open` で外から開く
  // （候補の Report のボタン、Work Layer のトレイの入口）ので、トリガーが無く、閉じるとフォーカスが
  // 失われる。開いたときにフォーカスを持っていた要素を覚えて、閉じるときに戻す。
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const japaneseProject = isJapaneseProjectLanguage(
    getCurrentProjectLanguage(),
  );

  const restoreForFolder = useCallback(
    (targetFolderId: string) => {
      if (!targetFolderId) return;
      const workspace = useWorkspaceStore.getState();
      const projectId = getCurrentProjectId();
      if (!projectId || !workspace.activeWorkspacePath) return;
      const scope = {
        projectId,
        workspacePath: workspace.activeWorkspacePath,
        openRevision: workspace.workspaceOpenRevision,
        folderId: targetFolderId,
      };
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      void restoreCodexStructureExtractionReview(scope)
        .then((restored) => {
          if (!restored || generationRef.current !== generation) return;
          const workspaceNow = useWorkspaceStore.getState();
          if (
            getCurrentProjectId() !== scope.projectId ||
            workspaceNow.activeWorkspacePath !== scope.workspacePath ||
            workspaceNow.workspaceOpenRevision !== scope.openRevision ||
            (restored.folderId && restored.folderId !== scope.folderId)
          ) {
            return;
          }
          setProjection(restored);
          setReviewTab("entity");
        })
        .catch(() => {
          // Soft-fail: empty review until the user runs analyze.
        });
    },
    [setProjection],
  );

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRuntimePolicy(null);
    void getNarrativeRuntimePolicy()
      .then((policy) => {
        if (!cancelled) setRuntimePolicy(policy);
      })
      .catch(() => {
        if (!cancelled) setRuntimePolicy(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const effectivePolicy = runtimePolicy
    ? { ...runtimePolicy, runtimeMode: runtimePolicy.effectiveMode }
    : null;
  const applyAllowed =
    !effectivePolicy || narrativeDomainApplyAllowed(effectivePolicy);
  const extractionAllowed =
    !effectivePolicy || narrativeExtractionAllowed(effectivePolicy);
  const applyBlockedMessage = runtimePolicy
    ? runtimePolicy.effectiveMode === "disabled"
      ? "codex.structureReview.applyBlocked.engineDisabled"
      : !applyAllowed
        ? "codex.structureReview.applyBlocked.reviewOnly"
        : null
    : null;

  useEffect(() => {
    if (!open) return;
    if (initialFolderId) setFolderId(initialFolderId);
    const workspace = useWorkspaceStore.getState();
    const projectId = getCurrentProjectId();
    if (!projectId || !workspace.activeWorkspacePath) return;
    const scope = {
      projectId,
      workspacePath: workspace.activeWorkspacePath,
      openRevision: workspace.workspaceOpenRevision,
      folderId: (initialFolderId ?? folderId) || undefined,
    };
    clearIfScopeMismatch(scope);
    const current = useCodexStructureExtractionStore.getState().projection;
    const matched =
      current &&
      current.projectId === scope.projectId &&
      current.workspacePath === scope.workspacePath &&
      current.openRevision === scope.openRevision &&
      (scope.folderId ? current.folderId === scope.folderId : true);
    if (matched) {
      if (current.folderId) setFolderId(current.folderId);
      return;
    }
    if (!scope.folderId) return;
    restoreForFolder(scope.folderId);
    // folderId intentionally omitted: open/initialFolder drive restore; user folder changes bump generation separately
    // eslint-disable-next-line react-hooks/exhaustive-deps -- folder changes are handled by the select onChange
  }, [open, initialFolderId, clearIfScopeMismatch, restoreForFolder]);

  const approvedCount = projection?.approvedCount ?? 0;

  const handleAnalyze = async () => {
    const projectId = getCurrentProjectId();
    const workspace = useWorkspaceStore.getState();
    if (!projectId || !workspace.activeWorkspacePath || !folderId) {
      setError(t("codex.structureReview.dialog.projectOrFolderRequired"));
      return;
    }
    const sceneNodes = getDescendantScenesInOrder(
      useTreeStore.getState().nodes,
      folderId,
    );
    if (sceneNodes.length === 0) {
      setError(t("codex.structureReview.dialog.noScenes"));
      return;
    }

    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const analysisSeq = analysisSeqRef.current + 1;
    analysisSeqRef.current = analysisSeq;
    setAnalyzing(true);
    setError(null);
    clearProjection();
    try {
      const authority = captureMutationAuthority(
        projectId,
        getCurrentProjectId,
      );
      const projectTypes = await listCodexTypes(projectId);
      // 画面の store は検索・種別で絞られうるので、解析の材料は DB のプロジェクト全体の Entry から作る
      // （絞られた材料だと、Native の catalog の古さの検査が NEX_READ_SET_STALE で止める）。
      const entries = await readCurrentCodexEntries(projectId);
      const catalogs = buildCodexStructureCatalogs({
        entries: entries.map((entry) => ({
          id: entry.id,
          name: entry.name ?? null,
          aliases: entry.aliases,
          type: entry.type,
          version: entry.version,
        })),
        projectTypes,
      });
      const existingRelations = buildExistingRelationCatalog(
        (await listCodexRelations(projectId)).map((row) => ({
          id: row.id,
          fromCodexId: row.fromCodexId,
          toCodexId: row.toCodexId,
          relationType: row.relationType,
          directionality:
            row.directionality === "symmetric" ? "symmetric" : "directed",
          label: row.label,
          inverseLabel: row.inverseLabel,
          semanticKey: row.semanticKey,
          version: row.version,
        })),
      );
      const next = await startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds: sceneNodes.map((scene) => scene.id),
        authority,
        workspacePath: workspace.activeWorkspacePath,
        openRevision: workspace.workspaceOpenRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations,
      });
      if (generationRef.current !== generation) return;
      setProjection(next);
      setReviewTab("entity");
    } catch (err) {
      if (generationRef.current === generation) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (analysisSeqRef.current === analysisSeq) {
        setAnalyzing(false);
      }
    }
  };

  const handleApply = async () => {
    if (usePendingEntityDecisions.getState().size > 0) return;
    const projectId = getCurrentProjectId();
    if (!projectId || !projection || approvedCount === 0) return;
    const generation = generationRef.current;
    // 押した時の作業場（path と開き直しの番号）。待った後に別の作業場へ替わっていれば、適用しない。
    const pressedWorkspace = getCurrentWorkspaceIdentity();
    // 押した時に承認されていた項目（待った後に、外れていないかを比べる）と、その関係の内容の印。
    const pressedProjection =
      useCodexStructureExtractionStore.getState().projection;
    // 切り替えの途中や、画面の内容を作った作業場でない時は、適用しない。
    if (!pressedProjection || !isCurrentReviewWorkspace(pressedProjection)) {
      return;
    }
    const pressedApproved = approvedApplicableKeys(pressedProjection);
    const pressedRelationContents = approvedRelationContents(pressedProjection);
    applyingRef.current = true;
    setApplying(true);
    setError(null);
    try {
      // 名前欄の打ちかけを送り、送信中の関係の直し・判断（承認を含む）が済むまで待つ（上限まで）。失敗・上限超えでは適用しない
      // （失敗の知らせは送った時に出ている。上限超えは、ここで知らせる）。待つ間は適用ボタンが処理中の表示になる。
      // 変換中の名前欄は送っていない。適用は、変換が終わって押し直してから行う。
      if (flushRelationDrafts() === "composing") return;
      const settlement = await settleRelationEdits({ includeDecisions: true });
      // 待つ間に閉じた・フォルダを選び直した・作品を切り替えた・作業場が替わった時は、適用も知らせもしない（開き直して押し直す）。
      if (
        generationRef.current !== generation ||
        getCurrentProjectId() !== projectId ||
        !isSameWorkspaceIdentity(pressedWorkspace)
      ) {
        return;
      }
      if (settlement !== "saved") {
        // 失敗の知らせは送った時に出ている。上限を超えた時は、ここで知らせる。
        if (settlement === "timeout") {
          toast.error(t("codex.structureReview.relationReview.saveFailed"));
        }
        return;
      }
      // 別のカードやタブで既に失敗した入力は、送信中の列には残っていない。
      if (hasUnsavedEntityText()) {
        toast.error(t("codex.structureReview.errorSave"));
        return;
      }
      // 待つ間に、押した時に承認されていた項目が 1 つでも外れていたら、取り込まず、画面も閉じない
      // （承認数が同じでも、別の項目に入れ替わっていることがあるので、件数では比べない）。
      // 外れた項目は承認待ちとして残るので、承認し直してから押し直す。
      const afterProjection =
        useCodexStructureExtractionStore.getState().projection;
      const approvedAfterWait = approvedApplicableKeys(afterProjection);
      if ([...pressedApproved].some((key) => !approvedAfterWait.has(key))) {
        // 内容の直しで外れた時だけ、承認し直す知らせを出す（送信の失敗・上限超えでは、上の知らせのまま）。
        if (
          approvalLostByEdit(
            pressedRelationContents,
            afterProjection,
            approvedAfterWait,
          )
        ) {
          toast.warning(
            t("codex.structureReview.relationReview.approvalLostOnApply"),
          );
        }
        return;
      }
      let excludedCount = 0;
      // 画面の store は検索・種別で絞られうるので、Apply の前の古さの検査には DB から読んだ
      // プロジェクト全体の Entry を使う。読めなければ空にして、検査を飛ばす（従来どおり）。
      const currentEntries = await readCurrentCodexEntries(projectId).catch(
        () => [],
      );
      // 読む間に作業場が替わった時も、適用も知らせもしない。
      if (!isSameWorkspaceIdentity(pressedWorkspace)) return;
      const applied = await applyCodexStructureExtractionReview({
        projectId,
        entries: currentEntries,
        onEntityApprovalsExcluded: (excluded) => {
          excludedCount = excluded.length;
          toast.warning(
            t("codex.structureReview.applyExcluded", {
              count: excluded.length,
              names: summarizeNames(excluded.map((item) => item.displayTitle)),
            }),
          );
        },
      });
      // 適用の途中で作業場が替わり、commit しなかった。知らせず、画面もそのままにする。
      if (applied === null) return;
      // 全部が外れて何も取り込まなかったときは、承認し直せるように review を残す。
      if (applied === 0 && excludedCount > 0) return;
      toast.success(
        t("codex.structureReview.dialog.applied", { count: applied }),
      );
      // commit の後に作業場が替わっていたら、いまの作業場の画面には触らない。
      if (!isSameWorkspaceIdentity(pressedWorkspace)) return;
      void useCodexStore
        .getState()
        .loadEntries()
        .catch(() => {});
      generationRef.current += 1;
      clearProjection();
      onOpenChange(false);
    } catch (err) {
      // 同じ項目への patch の重なり・別名の条件の外れは、Apply の前に止めて理由を出す（打ち手 1）。
      if (err instanceof CodexStructureApplyBlockedError) {
        setError(
          t(
            err.kind === "same-entry-patch"
              ? "codex.structureReview.applyBlocked.sameEntryPatch"
              : "codex.structureReview.applyBlocked.surfaceAlias",
            { names: summarizeNames(err.displayTitles) },
          ),
        );
      } else {
        const message = err instanceof Error ? err.message : String(err);
        setError(
          message.includes("NARRATIVE_REVIEW_ONLY")
            ? t("codex.structureReview.applyBlocked.reviewOnly")
            : message.includes("NARRATIVE_ENGINE_DISABLED")
              ? t("codex.structureReview.applyBlocked.engineDisabled")
              : message,
        );
      }
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };

  const handleClose = (next: boolean) => {
    if (!next) {
      // Invalidate in-flight restore/analyze publishes; keep warm projection
      // for the same folder/workspace until Apply or folder change.
      generationRef.current += 1;
    }
    onOpenChange(next);
  };

  const handleEvidenceClick = (evidence: { sceneId?: string | null }) => {
    if (!evidence.sceneId) return;
    openEditorDocument(
      {
        target: { kind: "scene", documentId: evidence.sceneId },
        mode: "pinned",
        revealEditor: true,
        focusEditor: false,
        syncSceneContext: true,
      },
      defaultEditorNavigationPorts,
    );
    handleClose(false);
  };

  const statesCount =
    (projection?.baseDetailCount ?? 0) + (projection?.phaseCount ?? 0);
  const visibleReviewTab =
    reviewTab === "states" && statesCount === 0 ? "entity" : reviewTab;
  useEffect(() => {
    if (reviewTab === "states" && statesCount === 0) {
      setReviewTab("entity");
    }
  }, [reviewTab, statesCount]);

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        className="flex max-h-[90vh] w-full max-w-3xl flex-col gap-3 overflow-hidden"
        data-testid="codex-structure-extract-dialog"
        onOpenAutoFocus={() => {
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current;
          returnFocusRef.current = null;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("codex.structureReview.dialog.title")}</DialogTitle>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              {t("codex.structureReview.dialog.targetFolder")}
            </span>
            <select
              className="rounded border border-input bg-background px-2 py-1.5 text-sm"
              value={folderId}
              onChange={(event) => {
                generationRef.current += 1;
                const nextFolderId = event.target.value;
                setFolderId(nextFolderId);
                clearProjection();
                restoreForFolder(nextFolderId);
              }}
              data-testid="codex-structure-folder-select"
            >
              <option value="">
                {t("codex.structureReview.dialog.selectFolder")}
              </option>
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.title}
                </option>
              ))}
            </select>
          </label>
          {!japaneseProject && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="codex-structure-unsupported-language"
            >
              {t("codex.structureReview.unsupportedLanguage")}
            </p>
          )}

          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          {applyBlockedMessage && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="codex-structure-apply-blocked"
            >
              {t(applyBlockedMessage)}
            </p>
          )}

          {(analyzing || projection) && (
            <CodexStructureExtractionProgress
              analyzing={analyzing}
              coverage={projection?.coverage ?? null}
              taskCounts={projection?.taskCounts ?? null}
              entityCount={projection?.entityCount ?? 0}
              relationCount={projection?.relationCount ?? 0}
              unresolvedCount={projection?.unresolvedCount ?? 0}
              skippedRelationalTerms={projection?.skippedRelationalTerms}
            />
          )}

          {projection?.carryover && (
            <CodexStructureCarryoverNote notice={projection.carryover} />
          )}

          {projection && (
            <CodexStructureFoldedDismissals
              key={projection.runId}
              surfaces={projection.foldedDismissedSurfaces}
              unavailable={projection.dismissalsUnavailable === true}
              onRestore={onRestoreDismissedCandidates}
              dismissedKeys={dismissedCandidateKeys}
            />
          )}

          {projection && (
            <>
              <div className="flex gap-1 border-b border-border pb-1">
                <button
                  type="button"
                  className={`rounded px-2 py-1 text-xs ${
                    reviewTab === "entity"
                      ? "bg-accent font-medium"
                      : "text-muted-foreground hover:bg-accent/50"
                  }`}
                  onClick={() => setReviewTab("entity")}
                  data-testid="codex-structure-tab-entity"
                >
                  {t("codex.structureReview.dialog.entityTab", {
                    count: projection.entityCount,
                  })}
                </button>
                <button
                  type="button"
                  className={`rounded px-2 py-1 text-xs ${
                    reviewTab === "relation"
                      ? "bg-accent font-medium"
                      : "text-muted-foreground hover:bg-accent/50"
                  }`}
                  onClick={() => setReviewTab("relation")}
                  data-testid="codex-structure-tab-relation"
                >
                  {t("codex.structureReview.dialog.relationTab", {
                    count: projection.relationCount,
                  })}
                </button>
                {statesCount > 0 && (
                  <button
                    type="button"
                    className={`rounded px-2 py-1 text-xs ${
                      reviewTab === "states"
                        ? "bg-accent font-medium"
                        : "text-muted-foreground hover:bg-accent/50"
                    }`}
                    onClick={() => setReviewTab("states")}
                    data-testid="codex-structure-tab-states"
                  >
                    {t("codex.structureReview.dialog.statesTab", {
                      count: statesCount,
                    })}
                  </button>
                )}
              </div>
              {visibleReviewTab === "entity" ? (
                <CodexEntityProposalReview
                  boundToStore
                  applying={applying}
                  isApplying={() => applyingRef.current}
                  onEvidenceClick={handleEvidenceClick}
                />
              ) : visibleReviewTab === "relation" ? (
                <CodexRelationProposalReview
                  boundToStore
                  onEvidenceClick={handleEvidenceClick}
                  applying={applying}
                />
              ) : (
                <CodexStatePhaseReview boundToStore applying={applying} />
              )}
            </>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <button
            type="button"
            className="rounded border border-input px-3 py-1.5 text-sm"
            onClick={() => handleClose(false)}
            disabled={analyzing || applying}
          >
            {t("codex.structureReview.dialog.close")}
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            onClick={() => void handleAnalyze()}
            disabled={
              !folderId ||
              !japaneseProject ||
              !extractionAllowed ||
              analyzing ||
              applying
            }
            data-testid="codex-structure-analyze"
          >
            {analyzing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {t("codex.structureReview.dialog.analyze")}
          </button>
          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            onClick={() => void handleApply()}
            disabled={
              approvedCount === 0 ||
              !applyAllowed ||
              analyzing ||
              applying ||
              decidingEntity
            }
            data-testid="codex-structure-apply"
          >
            {applying
              ? t("codex.structureReview.dialog.applying")
              : t("codex.structureReview.dialog.apply", {
                  count: approvedCount,
                })}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
