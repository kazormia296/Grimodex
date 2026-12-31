import {
  lazy,
  Suspense,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type SyntheticEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { NarrativeProposalDecision } from "@/features/narrative-extraction/runtime/types";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";
import {
  beginEntityDecision,
  finishEntityDecision,
  hasUnsavedEntityText,
  useBulkEntityDecision,
  useEntityTextEdits,
  usePendingEntityDecisions,
  type EntityTextEdit,
} from "./entityReviewEdits";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { CodexExtractionEvidencePane } from "./CodexExtractionEvidencePane";
import {
  BLOCKED_REASON_IDENTITY_RULE_EXCLUDED,
  BLOCKED_REASON_LEARNED_RULE_CHANGED,
  CodexIdentityRuleExcludedError,
} from "./extraction/blockedReasons";
import { isLearnedRuleChangeBlocked } from "./extraction/learnedRuleChange";
import { computeProposalSceneNotes } from "./extraction/proposalSceneNotes";
import {
  registerRelationDraftFlusher,
  relationEditWaitPolicy,
  trackDecisionForApply,
  type RelationDraftFlush,
} from "./relationEditQueue";
import { CodexEntityProposalCard } from "./CodexEntityProposalCard";
import { CodexEntityResolutionPicker } from "./CodexEntityResolutionPicker";
import { isCodexIdentityCorrectionUiEnabled } from "./identityCorrection/codexIdentityCorrectionUiFlag";
import { isCodexStructureSourceStale } from "./codexStructureSaveFailure";
import {
  catalogEntityDisplayName,
  bulkApproveSafeCodexStructureProposals,
  readCurrentCodexEntries,
  decideCodexStructureProposal,
  reviseCodexStructureProposal,
  resolveCodexStructureBinding,
  surfaceAliasVerdictForReview,
  CodexSurfaceAliasNotAllowedError,
} from "./codexStructureExtractionApi";
import {
  PERSON_TYPE_SLUG,
  type CurrentCodexEntryRecord,
} from "./extraction/entityBulkSafety";
import {
  hasSurfaceAlias,
  type SurfaceAliasDecline,
} from "./extraction/surfaceAlias";
import {
  isSafeForCodexEntityBulkApprove,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexReviewEvidenceQuote,
} from "./codexStructureExtractionStore";

// 結び先の選び直しと「次からも覚える」は旗（既定で閉じる）の裏で、開いた時だけ要るので、1 つの
// 遅延 chunk にする。
const ProposalRuleSections = lazy(
  () => import("./identityCorrection/ProposalRuleSections"),
);

export interface CodexEntityProposalReviewProps {
  readonly proposals?: readonly CodexEntityReviewProposal[];
  readonly selectedProposalId?: string | null;
  readonly onSelectProposal?: (proposalId: string) => void;
  readonly onEvidenceClick?: (evidence: CodexReviewEvidenceQuote) => void;
  /** When true, reads/writes the codexStructureExtractionStore. */
  readonly boundToStore?: boolean;
  readonly applying?: boolean;
  readonly isApplying?: () => boolean;
  /**
   * 今の Codex の Entry の読み出し（プロジェクト全体）。一括承認の再検査と、承認で固定する op の版に
   * 使う（run 時点の版でなく今の版）。既定は DB。画面の store は検索・種別で絞られるので使わない。
   */
  readonly readEntries?: (
    projectId: string,
  ) => Promise<readonly CurrentCodexEntryRecord[]>;
}

/** 別名に足せない理由のうち、画面で作者に知らせるもの（敬称の形ではあるが足せない場合）。 */
const SURFACE_ALIAS_NOTE_KEYS: Partial<Record<SurfaceAliasDecline, string>> = {
  "same-entry-patch": "sameEntryPatch",
  "exact-other": "exactOther",
  "partial-other": "partialOther",
  excluded: "excluded",
};
const EMPTY_PROPOSALS: readonly CodexEntityReviewProposal[] = [];

function currentRevision(proposalId: string) {
  return useCodexStructureExtractionStore
    .getState()
    .projection?.proposals.find((item) => item.proposalId === proposalId)
    ?.revisionId;
}

let reviewGeneration = 0;
useCodexStructureExtractionStore.subscribe(({ projection }, previous) => {
  const before = previous.projection;
  if (
    projection?.runId !== before?.runId ||
    projection?.proposalSetId !== before?.proposalSetId ||
    projection?.projectId !== before?.projectId ||
    projection?.workspacePath !== before?.workspacePath ||
    projection?.openRevision !== before?.openRevision ||
    projection?.folderId !== before?.folderId
  ) {
    reviewGeneration++;
    useBulkEntityDecision.setState(null, true);
    usePendingEntityDecisions.setState(new Map(), true);
    useEntityTextEdits.setState(new Map(), true);
  }
});

function updateTextEdit(key: string, edit: EntityTextEdit | null) {
  const edits = new Map(useEntityTextEdits.getState());
  if (edit) edits.set(key, edit);
  else edits.delete(key);
  useEntityTextEdits.setState(edits, true);
}

// タブを離れても同じ入力の保存を待ち、別の抽出や打ち直し後の入力とは混ぜない。
const textSaves = new WeakMap<EntityTextEdit, Promise<boolean>>();

async function settleEntityTextSaves(proposalId?: string) {
  const edits = useEntityTextEdits.getState();
  const inputs = proposalId
    ? [
        edits.get(`canonicalName:${proposalId}`),
        edits.get(`summary:${proposalId}`),
      ]
    : [...edits.values()];
  const saves = inputs.map((input) => input && textSaves.get(input));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(
      () => resolve("timeout"),
      relationEditWaitPolicy.limitMs,
    );
  });
  try {
    const result = await Promise.race([Promise.all(saves), limit]);
    if (result === "timeout") return result;
    return result.includes(false) ? "failed" : "saved";
  } finally {
    clearTimeout(timer);
  }
}

/** blur と適用で同じ入力を二度送らず、保存中に打ち直した分は残す。 */
function useEntityTextDraft(
  proposalId: string | undefined,
  field: "canonicalName" | "summary",
  onError: (error: unknown) => void,
) {
  const key = `${field}:${proposalId}`;
  const draft = useEntityTextEdits((edits) =>
    proposalId ? edits.get(key) : undefined,
  );
  // 未確定の文字だけは欄に留め、変換前の入力を上書きしない。
  const [localText, setLocalText] = useState<string>();
  const composition = useRef<{ commitAfterEnd: boolean } | null>(null);

  const submit = (retry = false) => {
    if (!proposalId) return;
    const edit = useEntityTextEdits.getState().get(key);
    if (!edit || edit.status === "saving") return;
    // 離れるだけでは失敗した入力を再送しない。欄の再確定でやり直す。
    if (edit.status === "failed" && !retry) return;
    const saving = { value: edit.value, status: "saving" } as const;
    updateTextEdit(key, saving);
    const save = reviseCodexStructureProposal({
      proposalId,
      patch: { [field]: edit.value },
    }).then(
      () => {
        if (useEntityTextEdits.getState().get(key) === saving) {
          // 押した時の入力（未送信か保存中）の保存で進んだ版だけを承認する。
          const approval = usePendingEntityDecisions.getState().get(proposalId);
          const input = approval?.inputs.get(key);
          if (approval && (input === edit || input === saving)) {
            approval.revisionId = currentRevision(proposalId) ?? null;
          }
          updateTextEdit(key, null);
        }
        return true;
      },
      (error: unknown) => {
        if (useEntityTextEdits.getState().get(key) === saving) {
          updateTextEdit(key, { value: edit.value, status: "failed" });
        }
        onError(error);
        return false;
      },
    );
    // 承認は入力ごとに待つ。まとめての適用には引き続き全件を登録する。
    textSaves.set(saving, trackDecisionForApply(save));
  };

  const flush = (retry = false): RelationDraftFlush => {
    if (composition.current) {
      composition.current.commitAfterEnd = true;
      return "composing";
    }
    submit(retry);
    return "sent";
  };

  useLayoutEffect(() => {
    if (proposalId && (draft || localText !== undefined)) {
      return registerRelationDraftFlusher(flush);
    }
  });

  // 欄が外れると確定イベントが届かない。未確定の文字は送らない。
  const leave = () => {
    submit();
    composition.current = null;
  };
  const onClose = useEffectEvent(leave);
  useLayoutEffect(() => () => onClose(), []);

  return {
    value: localText ?? draft?.value,
    isComposing: () => composition.current !== null,
    flush,
    clear: () => {
      leave();
      setLocalText(undefined);
    },
    handlers: {
      onChange: (
        event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => {
        const value = event.target.value;
        if (composition.current || !proposalId) setLocalText(value);
        else updateTextEdit(key, { value, status: "draft" });
      },
      onBlur: () => flush(true),
      onCompositionStart: () => {
        composition.current = { commitAfterEnd: false };
      },
      onCompositionEnd: () => {
        if (!composition.current) return;
        const pending = composition.current.commitAfterEnd;
        composition.current = null;
        if (proposalId && localText !== undefined) {
          updateTextEdit(key, { value: localText, status: "draft" });
          setLocalText(undefined);
        }
        if (pending) submit();
      },
    },
  };
}

/**
 * Entity Proposal list + detail split (mirrors Chronicle Proposal Review).
 */
export function CodexEntityProposalReview({
  proposals: proposalsProp,
  selectedProposalId: selectedProp,
  onSelectProposal,
  onEvidenceClick,
  boundToStore = true,
  applying = false,
  isApplying = () => applying,
  readEntries = readCurrentCodexEntries,
}: CodexEntityProposalReviewProps) {
  const { t } = useTranslation();
  const storeProjection = useCodexStructureExtractionStore((s) => s.projection);
  const storeSelected = useCodexStructureExtractionStore(
    (s) => s.selectedProposalId,
  );
  const selectProposal = useCodexStructureExtractionStore(
    (s) => s.selectProposal,
  );
  const proposals =
    proposalsProp ?? storeProjection?.proposals ?? EMPTY_PROPOSALS;
  const selectedProposalId =
    selectedProp !== undefined
      ? selectedProp
      : boundToStore
        ? storeSelected
        : (proposals[0]?.proposalId ?? null);

  const selected = useMemo(
    () =>
      proposals.find(
        (proposal) => proposal.proposalId === selectedProposalId,
      ) ?? null,
    [proposals, selectedProposalId],
  );

  const sceneNotes = useMemo(
    () => computeProposalSceneNotes(proposals),
    [proposals],
  );

  const bulk = useBulkEntityDecision();
  const pending = usePendingEntityDecisions();
  // disabled が描画される前に届いた操作も、詳細欄の入口で止める。
  const guardInput = (event: SyntheticEvent) => {
    if (
      selected &&
      usePendingEntityDecisions.getState().has(selected.proposalId)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const applied = Boolean(selected?.application);
  const editableId =
    boundToStore && !applied ? selected?.proposalId : undefined;
  const draftName = useEntityTextDraft(editableId, "canonicalName", (error) =>
    toast.error(
      saveFailureMessage(
        error,
        t("codex.structureReview.entityReview.saveNameFailed"),
      ),
    ),
  );
  const draftSummary = useEntityTextDraft(editableId, "summary", (error) =>
    toast.error(
      saveFailureMessage(
        error,
        t("codex.structureReview.entityReview.saveSummaryFailed"),
      ),
    ),
  );

  const nameValue =
    draftName.value ??
    selected?.proposal.payload.canonicalName ??
    selected?.displayTitle ??
    "";
  const summaryValue = (() => {
    if (draftSummary.value !== undefined) return draftSummary.value;
    if (!selected) return "";
    const binding = selected.proposal.payload.binding;
    if (binding.kind === "create-new") return binding.entry.summary ?? "";
    if (
      binding.kind === "bind-existing" &&
      binding.enrichment.summary.kind === "fill-if-empty"
    ) {
      return binding.enrichment.summary.value;
    }
    return "";
  })();

  const handleSelect = (proposalId: string) => {
    draftName.clear();
    draftSummary.clear();
    if (onSelectProposal) onSelectProposal(proposalId);
    else if (boundToStore) selectProposal(proposalId);
  };

  const captureApprovalScope = () => {
    const generation = reviewGeneration;
    const workspace = getWorkspaceBindingRevision();
    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    return {
      isCurrent: () =>
        !isApplying() &&
        isCurrentMutationAuthority(authority) &&
        generation === reviewGeneration &&
        workspace === getWorkspaceBindingRevision(),
      failed: () => {
        // 別の作業場には前の承認の通知を出さない。
        if (workspace === getWorkspaceBindingRevision()) {
          toast.error(t("codex.structureReview.errorSave"));
        }
        return false;
      },
    };
  };

  const needsSave = (proposalId?: string) =>
    hasUnsavedEntityText(proposalId) ||
    ((!proposalId || proposalId === editableId) &&
      (draftName.isComposing() || draftSummary.isComposing()));
  const saveBeforeApproval = async (
    scope: ReturnType<typeof captureApprovalScope>,
    proposalId?: string,
  ) => {
    if (!proposalId || proposalId === editableId) {
      const name = draftName.flush();
      const summary = draftSummary.flush();
      // 変換中は保存だけ予約し、承認は確定後に押し直す。
      if (name === "composing" || summary === "composing") {
        return scope.failed();
      }
    }
    const result = await settleEntityTextSaves(proposalId);
    if (result === "failed") return false; // 保存側で通知済み。
    if (!scope.isCurrent() || result === "timeout" || needsSave(proposalId)) {
      return scope.failed();
    }
    return true;
  };

  const readApprovalEntries = async (proposal: CodexEntityReviewProposal) => {
    if (
      proposal.proposal.payload.binding.kind !== "bind-existing" ||
      !storeProjection
    ) {
      return;
    }
    // 既存 Entry の今の版で op を固定する。読めなければ従来どおり run 時点の版を使う。
    try {
      return await readEntries(storeProjection.projectId);
    } catch {
      return undefined;
    }
  };

  const decide = async (
    proposal: CodexEntityReviewProposal,
    status: NarrativeProposalDecision,
  ) => {
    if (!boundToStore || isApplying()) return;
    const { proposalId, revisionId } = proposal;
    const approval = beginEntityDecision(proposalId, revisionId);
    if (!approval) return;
    try {
      if (status !== "approved") {
        // 欄が無効になると変換終了が遅れて届くか、届かない。未確定の文字は送らない。
        if (proposalId === editableId) {
          if (draftName.isComposing()) draftName.clear();
          if (draftSummary.isComposing()) draftSummary.clear();
        }
        await decideCodexStructureProposal({ proposalId, status });
        return;
      }
      const scope = captureApprovalScope();
      if (
        needsSave(proposalId) &&
        !(await saveBeforeApproval(scope, proposalId))
      ) {
        return;
      }
      const entries = await readApprovalEntries(proposal);
      if (
        !scope.isCurrent() ||
        needsSave(proposalId) ||
        !approval.revisionId ||
        currentRevision(proposalId) !== approval.revisionId
      ) {
        return scope.failed();
      }
      const saved = await decideCodexStructureProposal({
        proposalId,
        status: "approved",
        ...(entries ? { entries } : {}),
      });
      if (saved === false) return scope.failed();
    } finally {
      finishEntityDecision(proposalId, approval);
    }
  };

  const safeProposals = proposals.filter(
    (proposal) =>
      proposal.applicability === "applicable" &&
      proposal.status === "unreviewed" &&
      !isLearnedRuleChangeBlocked(proposal) &&
      isSafeForCodexEntityBulkApprove(proposal.safety),
  );
  const canBulkApprove = safeProposals.some(
    (proposal) => !pending.has(proposal.proposalId),
  );
  const safeCount = safeProposals.length;
  const safeBindCount = safeProposals.filter(
    (proposal) => proposal.proposal.payload.binding.kind === "bind-existing",
  ).length;
  const safeCreateCount = safeCount - safeBindCount;
  // 一括で通した結び付け（取り込み前）。作者が見返す一覧（T3）。
  const bulkBound = proposals.filter(
    (proposal) =>
      proposal.bulkApprovedExactBind === true &&
      proposal.status === "approved" &&
      !proposal.application,
  );

  const unresolvedBinding =
    !applied && selected?.proposal.payload.binding.kind === "unresolved"
      ? selected.proposal.payload.binding
      : null;

  const candidateLabels = useMemo(() => {
    const catalog = storeProjection?.catalog;
    if (!catalog) return undefined;
    return new Map(
      catalog.entities.map((entity) => [
        entity.ref,
        catalogEntityDisplayName(entity.ref, catalog),
      ]),
    );
  }, [storeProjection?.catalog]);

  const targetNameOf = (proposal: CodexEntityReviewProposal) => {
    const binding = proposal.proposal.payload.binding;
    if (binding.kind !== "bind-existing") return undefined;
    return catalogEntityDisplayName(
      binding.entityRef,
      storeProjection?.catalog,
    );
  };

  // 打ち手 1：結び先に選んだ表記を別名にも足すか（既定 OFF）。画面の判定は run の catalog での
  // 見込み（除外語は見ない）。チェックを入れる時・承認時・Apply の前に、今の Codex で確かめ直す。
  const surfaceAlias = (() => {
    if (
      !selected ||
      applied ||
      !boundToStore ||
      !storeProjection ||
      selected.proposal.payload.binding.kind !== "bind-existing"
    ) {
      return null;
    }
    const payload = selected.proposal.payload;
    // AI の明示の別名に同じ表記があれば、既に足される（チェックは効かない）ので出さない。
    if (
      payload.aliases.some(
        (alias) =>
          alias.status === "explicit" &&
          alias.surface === payload.canonicalName.trim(),
      )
    ) {
      return null;
    }
    const on = hasSurfaceAlias(payload);
    const base = surfaceAliasVerdictForReview(
      selected,
      storeProjection,
      undefined,
      { sameEntry: false },
    );
    const verdict = base.ok
      ? surfaceAliasVerdictForReview(selected, storeProjection)
      : base;
    const noteKey = verdict.ok
      ? undefined
      : SURFACE_ALIAS_NOTE_KEYS[verdict.reason];
    if (!on && !verdict.ok && !noteKey) return null;
    // 一括承認（打ち手 2）は結び先が人物の型のときだけなので、連鎖の文言もそのときだけ出す。
    const binding = payload.binding;
    const targetTypeRef =
      binding.kind === "bind-existing"
        ? storeProjection.catalog?.entities.find(
            (entity) => entity.ref === binding.entityRef,
          )?.typeRef
        : undefined;
    const targetIsPerson =
      storeProjection.catalog?.types.find((type) => type.ref === targetTypeRef)
        ?.slug === PERSON_TYPE_SLUG;
    return {
      on,
      verdict,
      noteKey,
      targetIsPerson,
      surface: payload.canonicalName,
      name: targetNameOf(selected) ?? "",
    };
  })();

  // 解析の後に本文か Codex が変わった拒否は、内部の文の代わりに直し方を出す。
  const saveFailureMessage = (error: unknown, fallback: string) => {
    if (isCodexStructureSourceStale(error)) {
      return t("codex.structureReview.sourceStale");
    }
    return error instanceof Error ? error.message : fallback;
  };

  const surfaceAliasErrorMessage = (error: unknown) => {
    if (error instanceof CodexSurfaceAliasNotAllowedError) {
      return t(
        `codex.structureReview.surfaceAlias.notAllowed.${
          SURFACE_ALIAS_NOTE_KEYS[error.reason] ?? "generic"
        }`,
      );
    }
    return saveFailureMessage(
      error,
      t("codex.structureReview.surfaceAlias.saveFailed"),
    );
  };

  return (
    <div
      className="grid min-h-[220px] grid-cols-1 gap-2 overflow-hidden rounded border border-border md:grid-cols-[minmax(180px,38%)_1fr]"
      data-testid="codex-entity-proposal-review"
    >
      <div className="flex max-h-80 flex-col border-b border-border md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-2 border-b border-border px-2 py-1.5">
          <span className="text-xs font-medium text-foreground">
            Entity Proposal
          </span>
          {boundToStore && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40"
              disabled={applying || !!bulk || !canBulkApprove}
              onClick={() => {
                if (
                  isApplying() ||
                  useBulkEntityDecision.getState() ||
                  pending !== usePendingEntityDecisions.getState()
                ) {
                  return;
                }
                const batch = {
                  ids: new Set(safeProposals.map((item) => item.proposalId)),
                  pending: new Set(pending.keys()),
                };
                useBulkEntityDecision.setState(batch, true);
                const approve = async () => {
                  if (
                    needsSave() &&
                    !(await saveBeforeApproval(captureApprovalScope()))
                  ) {
                    return;
                  }
                  return bulkApproveSafeCodexStructureProposals({
                    readEntries,
                  });
                };
                void approve()
                  .then((result) => {
                    if (!result) return;
                    if (result.failed.length > 0) {
                      toast.error(
                        t("codex.structureReview.entityReview.approveFailed", {
                          count: result.failed.length,
                        }),
                        result.failed.some((item) =>
                          isCodexStructureSourceStale(item.error),
                        )
                          ? {
                              description: t(
                                "codex.structureReview.sourceStale",
                              ),
                            }
                          : undefined,
                      );
                    }
                    if (result.approvedBindExisting > 0) {
                      toast.success(
                        t("codex.structureReview.bulkApproved", {
                          count: result.approved,
                          createCount: result.approvedCreateNew,
                          bindCount: result.approvedBindExisting,
                        }),
                      );
                    }
                    const excluded = result.excluded;
                    const unreadable = excluded.filter(
                      (item) => item.reason === "codex-unreadable",
                    ).length;
                    const noLongerSafe = excluded.filter(
                      (item) => item.reason === "no-longer-safe",
                    ).length;
                    const rechecked =
                      excluded.length - unreadable - noLongerSafe;
                    if (unreadable > 0) {
                      toast.warning(
                        t("codex.structureReview.bulkCodexUnreadable", {
                          count: unreadable,
                        }),
                      );
                    }
                    if (rechecked > 0) {
                      toast.warning(
                        t("codex.structureReview.bulkExcluded", {
                          count: rechecked,
                        }),
                      );
                    }
                    if (noLongerSafe > 0) {
                      toast.warning(
                        t("codex.structureReview.bulkNoLongerSafe", {
                          count: noLongerSafe,
                        }),
                      );
                    }
                  })
                  .catch((error) => {
                    toast.error(
                      saveFailureMessage(
                        error,
                        t(
                          "codex.structureReview.entityReview.bulkApproveFailed",
                        ),
                      ),
                    );
                  })
                  .finally(() => {
                    if (useBulkEntityDecision.getState() === batch) {
                      useBulkEntityDecision.setState(null, true);
                    }
                  });
              }}
              data-testid="codex-bulk-approve-safe"
            >
              {t("codex.structureReview.entityReview.bulkApproveSafe")}
              {safeCount > 0 ? ` (${safeCount})` : ""}
            </button>
          )}
        </div>
        {boundToStore && safeCount > 0 && (
          <p
            className="border-b border-border px-2 py-1 text-[10px] text-muted-foreground"
            data-testid="codex-bulk-approve-breakdown"
          >
            {t("codex.structureReview.bulkBreakdown", {
              createCount: safeCreateCount,
              bindCount: safeBindCount,
            })}
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {proposals.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              {t("codex.structureReview.entityReview.noEntities")}
            </p>
          ) : (
            proposals.map((proposal) => (
              <CodexEntityProposalCard
                key={proposal.proposalId}
                proposal={proposal}
                applying={
                  applying ||
                  pending.has(proposal.proposalId) ||
                  bulk?.ids.has(proposal.proposalId)
                }
                selected={proposal.proposalId === selectedProposalId}
                targetName={targetNameOf(proposal)}
                sceneNote={sceneNotes.get(proposal.proposalId)}
                onSelect={() => handleSelect(proposal.proposalId)}
                onDecide={(status) => {
                  void decide(proposal, status).catch((error) => {
                    toast.error(
                      error instanceof CodexSurfaceAliasNotAllowedError
                        ? surfaceAliasErrorMessage(error)
                        : error instanceof CodexIdentityRuleExcludedError
                          ? t(
                              "codex.structureReview.blockedReason.identityRuleExcluded",
                            )
                          : saveFailureMessage(
                              error,
                              t("codex.structureReview.errorSave"),
                            ),
                    );
                  });
                }}
              />
            ))
          )}
          {bulkBound.length > 0 && (
            <details
              className="border-t border-border px-2 py-1.5"
              data-testid="codex-bulk-bound-list"
            >
              <summary className="cursor-pointer text-[11px] font-medium text-foreground">
                {t("codex.structureReview.boundList.title", {
                  count: bulkBound.length,
                })}
              </summary>
              <p className="py-1 text-[10px] text-muted-foreground">
                {t("codex.structureReview.boundList.hint")}
              </p>
              <ul className="flex flex-col gap-0.5">
                {bulkBound.map((proposal) => (
                  <li key={proposal.proposalId}>
                    <button
                      type="button"
                      className="w-full truncate rounded px-1 py-0.5 text-left text-[11px] hover:bg-accent/40"
                      onClick={() => handleSelect(proposal.proposalId)}
                      data-testid={`codex-bulk-bound-item-${proposal.proposalId}`}
                    >
                      {t("codex.structureReview.boundList.item", {
                        surface: proposal.proposal.payload.canonicalName,
                        target: targetNameOf(proposal) ?? "",
                      })}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </div>

      <div className="flex max-h-80 min-w-0 flex-col gap-3 overflow-y-auto px-3 py-2">
        <span className="text-xs font-medium text-foreground">
          {t("codex.structureReview.entityReview.details")}
        </span>
        {!selected ? (
          <p className="text-xs text-muted-foreground">
            {t("codex.structureReview.entityReview.selectProposal")}
          </p>
        ) : (
          <fieldset
            className="contents"
            disabled={pending.has(selected.proposalId)}
            onClickCapture={guardInput}
            onChangeCapture={guardInput}
            onBlurCapture={guardInput}
            onCompositionStartCapture={guardInput}
          >
            {applied && (
              <p
                className="text-[10px] text-muted-foreground"
                data-testid="codex-entity-applied-readonly"
              >
                {t("codex.structureReview.entityReview.appliedReadonly")}
              </p>
            )}
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Canonical Name</span>
              <input
                className="rounded border border-input bg-background px-2 py-1 text-sm disabled:opacity-60"
                value={nameValue}
                disabled={applied || applying}
                {...draftName.handlers}
                data-testid="codex-entity-name-input"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Summary</span>
              <textarea
                className="min-h-[64px] rounded border border-input bg-background px-2 py-1 text-sm disabled:opacity-60"
                value={summaryValue}
                disabled={applied || applying || !!unresolvedBinding}
                {...draftSummary.handlers}
                data-testid="codex-entity-summary-input"
              />
            </label>

            {!applied &&
              selected.proposal.payload.typeResolution.status !== "resolved" &&
              boundToStore &&
              storeProjection?.catalog?.types &&
              storeProjection.catalog.types.length > 0 && (
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Codex Type</span>
                  <select
                    className="rounded border border-input bg-background px-2 py-1 text-sm"
                    value=""
                    onChange={(event) => {
                      const typeRef = event.target.value;
                      if (!typeRef) return;
                      void reviseCodexStructureProposal({
                        proposalId: selected.proposalId,
                        patch: { typeRef },
                      }).catch((error) => {
                        toast.error(
                          saveFailureMessage(
                            error,
                            t(
                              "codex.structureReview.entityReview.saveTypeFailed",
                            ),
                          ),
                        );
                      });
                    }}
                    data-testid="codex-entity-type-select"
                  >
                    <option value="">
                      {t("codex.structureReview.entityReview.selectType")}
                    </option>
                    {storeProjection.catalog.types.map((type) => (
                      <option key={type.ref} value={type.ref}>
                        {type.label} ({type.ref})
                      </option>
                    ))}
                  </select>
                </label>
              )}

            {unresolvedBinding && boundToStore && (
              <CodexEntityResolutionPicker
                allowCreateNew={unresolvedBinding.allowCreateNew}
                candidates={unresolvedBinding.candidates}
                candidateLabels={candidateLabels}
                onCreateNew={() =>
                  void resolveCodexStructureBinding({
                    proposalId: selected.proposalId,
                    resolution: { kind: "create-new" },
                  }).catch((error) => {
                    toast.error(
                      saveFailureMessage(
                        error,
                        t(
                          "codex.structureReview.entityReview.resolveBindingFailed",
                        ),
                      ),
                    );
                  })
                }
                onUseExisting={(entityRef) =>
                  void resolveCodexStructureBinding({
                    proposalId: selected.proposalId,
                    resolution: { kind: "bind-existing", entityRef },
                  }).catch((error) => {
                    toast.error(
                      saveFailureMessage(
                        error,
                        t(
                          "codex.structureReview.entityReview.resolveBindingFailed",
                        ),
                      ),
                    );
                  })
                }
              />
            )}

            {surfaceAlias &&
              (surfaceAlias.on || surfaceAlias.verdict.ok ? (
                <div
                  className="flex flex-col gap-1 rounded border border-border px-2 py-1.5 text-xs"
                  data-testid="codex-surface-alias"
                >
                  <label className="flex items-center gap-2 text-foreground">
                    <input
                      type="checkbox"
                      checked={surfaceAlias.on}
                      disabled={applied || applying}
                      onChange={(event) => {
                        void reviseCodexStructureProposal({
                          proposalId: selected.proposalId,
                          patch: { addSurfaceAlias: event.target.checked },
                          readEntries,
                        }).catch((error) => {
                          toast.error(surfaceAliasErrorMessage(error));
                        });
                      }}
                      data-testid="codex-surface-alias-toggle"
                    />
                    {t("codex.structureReview.surfaceAlias.label", {
                      surface: surfaceAlias.surface,
                      name: surfaceAlias.name,
                    })}
                  </label>
                  <span className="text-muted-foreground">
                    {t(
                      surfaceAlias.targetIsPerson
                        ? "codex.structureReview.surfaceAlias.hint"
                        : "codex.structureReview.surfaceAlias.hintNoBulk",
                      {
                        surface: surfaceAlias.surface,
                        name: surfaceAlias.name,
                      },
                    )}
                  </span>
                  {surfaceAlias.on && !surfaceAlias.verdict.ok && (
                    <span
                      className="text-destructive"
                      data-testid="codex-surface-alias-warning"
                    >
                      {t(
                        `codex.structureReview.surfaceAlias.notAllowed.${
                          surfaceAlias.noteKey ?? "generic"
                        }`,
                      )}
                    </span>
                  )}
                </div>
              ) : (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="codex-surface-alias-note"
                >
                  {t(
                    `codex.structureReview.surfaceAlias.notAllowed.${surfaceAlias.noteKey}`,
                  )}
                </p>
              ))}

            {boundToStore &&
              storeProjection &&
              isCodexIdentityCorrectionUiEnabled() && (
                <Suspense fallback={null}>
                  <ProposalRuleSections
                    key={selected.proposalId}
                    proposal={selected}
                    catalog={storeProjection.catalog}
                    projectId={storeProjection.projectId}
                  />
                </Suspense>
              )}
          </fieldset>
        )}
        {selected && (
          <CodexExtractionEvidencePane
            proposal={
              isLearnedRuleChangeBlocked(selected)
                ? {
                    ...selected,
                    blockedReason: selected.identityRuleExcluded
                      ? BLOCKED_REASON_IDENTITY_RULE_EXCLUDED
                      : BLOCKED_REASON_LEARNED_RULE_CHANGED,
                  }
                : selected
            }
            bindingLabels={{
              entityName: (() => {
                const binding = selected.proposal.payload.binding;
                return binding.kind === "bind-existing"
                  ? (storeProjection?.catalog?.entities.find(
                      (entity) => entity.ref === binding.entityRef,
                    )?.name ?? null)
                  : null;
              })(),
              typeLabel: (() => {
                const typeResolution = selected.proposal.payload.typeResolution;
                return typeResolution.status === "resolved"
                  ? (storeProjection?.catalog?.types.find(
                      (type) => type.ref === typeResolution.typeRef,
                    )?.label ?? null)
                  : null;
              })(),
            }}
            onEvidenceClick={onEvidenceClick}
          />
        )}
      </div>
    </div>
  );
}
