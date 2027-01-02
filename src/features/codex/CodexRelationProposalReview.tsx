import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { NarrativeProposalStatus } from "@/features/narrative-extraction/runtime/types";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  getCurrentWorkspaceIdentity,
  isSameWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { CodexExtractionEvidencePane } from "./CodexExtractionEvidencePane";
import {
  CodexRelationEditor,
  type CodexRelationEditPatch,
} from "./CodexRelationEditor";
import { CodexRelationProposalCard } from "./CodexRelationProposalCard";
import { CodexRelationReading } from "./CodexRelationReading";
import { decideCodexStructureProposal } from "./codexStructureExtractionApi";
import { isCodexStructureSourceStale } from "./codexStructureSaveFailure";
import {
  beginRelationDecision,
  flushRelationDrafts,
  markRelationDecisionSent,
  settleRelationEdits,
  trackDecisionForApply,
  trackRelationEdit,
  type RelationDecisionToken,
} from "./relationEditQueue";
import {
  reviseCodexStructureRelation,
  swapCodexStructureRelationEndpoints,
} from "./codexStructureExtractionApi";
import {
  useCodexStructureExtractionStore,
  type CodexRelationReviewProposal,
  type CodexReviewEvidenceQuote,
} from "./codexStructureExtractionStore";

export interface CodexRelationProposalReviewProps {
  readonly proposals?: readonly CodexRelationReviewProposal[];
  readonly selectedProposalId?: string | null;
  readonly onSelectProposal?: (proposalId: string) => void;
  readonly onEvidenceClick?: (evidence: CodexReviewEvidenceQuote) => void;
  /** When true, reads/writes the codexStructureExtractionStore. */
  readonly boundToStore?: boolean;
  /** まとめての適用の待ち中は、名前・向き・端の入れ替えを触れなくする。 */
  readonly applying?: boolean;
}

/**
 * 一致（already-satisfied）か適用済みの関係は、名前の欄が無くなり、直しも拒まれる。
 * 表示中の一覧と store の両方を見る（store が先に変わり、描画が後から追いつくことがあるため）。
 */
function isRelationSettled(
  proposalId: string,
  displayed: readonly CodexRelationReviewProposal[],
): boolean {
  const stored =
    useCodexStructureExtractionStore.getState().projection?.relationProposals ??
    [];
  return [...displayed, ...stored].some(
    (proposal) =>
      proposal.proposalId === proposalId &&
      (Boolean(proposal.application) ||
        proposal.applicability === "already-satisfied"),
  );
}

/**
 * Relation Proposal list + detail. Bulk approve is disabled (spec §22).
 */
export function CodexRelationProposalReview({
  proposals: proposalsProp,
  selectedProposalId: selectedProp,
  onSelectProposal,
  onEvidenceClick,
  boundToStore = true,
  applying = false,
}: CodexRelationProposalReviewProps) {
  const { t } = useTranslation();
  const reportSaveFailure = (error: unknown) => {
    toast.error(
      isCodexStructureSourceStale(error)
        ? t("codex.structureReview.sourceStale")
        : t("codex.structureReview.relationReview.saveFailed"),
    );
  };
  const storeProjection = useCodexStructureExtractionStore((s) => s.projection);
  const storeSelected = useCodexStructureExtractionStore(
    (s) => s.selectedRelationProposalId,
  );
  const selectRelationProposal = useCodexStructureExtractionStore(
    (s) => s.selectRelationProposal,
  );

  const proposals = useMemo(
    () => proposalsProp ?? storeProjection?.relationProposals ?? [],
    [proposalsProp, storeProjection?.relationProposals],
  );
  // 送信の判断に使う、表示中の一覧の最新（描画の後に入る）。
  const latestProposalsRef = useRef(proposals);
  useLayoutEffect(() => {
    latestProposalsRef.current = proposals;
  });

  /**
   * 名前の確定を送る。一致・適用済みの関係は送らない（欄が無くなった後の打鍵で通知を出さない）。
   * 送った後に一致・適用済みになって拒まれた時も通知しない。それ以外の失敗は知らせる。
   */
  const sendRelationPatch = (
    proposalId: string,
    patch: CodexRelationEditPatch,
  ): Promise<boolean> => {
    if (isRelationSettled(proposalId, latestProposalsRef.current)) {
      return Promise.resolve(true);
    }
    return trackRelationEdit(
      reviseCodexStructureRelation({ proposalId, patch }).then(
        (saved) => saved !== false,
        (error: unknown) => {
          if (isRelationSettled(proposalId, latestProposalsRef.current)) {
            return true;
          }
          reportSaveFailure(error);
          return false;
        },
      ),
    );
  };

  /** 端の入れ替えも送信中として数える（その後の承認は、入れ替え後の向きで行う）。 */
  const sendSwap = (proposalId: string): Promise<boolean> =>
    trackRelationEdit(
      swapCodexStructureRelationEndpoints({ proposalId }).then(
        (saved) => saved !== false,
        (error: unknown) => {
          reportSaveFailure(error);
          return false;
        },
      ),
    );

  /**
   * 関係の判断（承認・却下・保留）を送る。適用が待つ対象にするのは、押した時の呼び手（trackDecisionForApply）。
   * 失敗は知らせて、false を返す。待つ間に作業場が替わって書かなかった時は、知らせずに false を返す。
   */
  const sendRelationDecision = (
    proposalId: string,
    status: Exclude<NarrativeProposalStatus, "unreviewed">,
    token: RelationDecisionToken,
  ): Promise<boolean> => {
    // ここから先は、後から押した判断で取り消さない（送信の呼び出しを始めたら送られる）。
    markRelationDecisionSent(token);
    return decideCodexStructureProposal({
      proposalId,
      status,
      kind: "relation",
    }).then(
      (saved) => saved !== false,
      (error: unknown) => {
        reportSaveFailure(error);
        return false;
      },
    );
  };

  // 承認を送っている関係（送信中の名前の直しを待っている間）。同じ関係の承認は受けない。
  const [approvingIds, setApprovingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const approvingRef = useRef<ReadonlySet<string>>(new Set());
  const updateApproving = (next: ReadonlySet<string>) => {
    approvingRef.current = next;
    setApprovingIds(next);
  };

  /**
   * 関係を承認する。名前欄の打ちかけを送り、送信中の直し（名前・端の入れ替え）が済むまで待ってから承認する
   * （承認の内容は store の値で決まる）。ほかの関係の判断（承認・却下・保留）の送信は待たない。
   * 結果は、承認を送った（または、待つ間に登録済みになって承認が要らない）時は true、送れなかった時は false。
   * 押した時点から適用が待つ（呼び手が trackDecisionForApply で包む）。
   */
  const approveRelation = async (proposalId: string): Promise<boolean> => {
    // 二度押しは、最初の承認の結果に任せる（ここでは決めない）。
    if (approvingRef.current.has(proposalId)) return true;
    // 押した時の判断。送る前に、後から押した判断（却下・保留・承認）で取り消されうる。
    const token = beginRelationDecision(proposalId);
    const reviewRunId =
      useCodexStructureExtractionStore.getState().projection?.runId;
    const reviewProjectId = getCurrentProjectId();
    // 押した時の作業場（path と開き直しの番号）。同じ作品 ID でも、作業場が替わっていれば承認しない。
    const reviewWorkspace = getCurrentWorkspaceIdentity();
    updateApproving(new Set([...approvingRef.current, proposalId]));
    try {
      // 変換中の打ちかけは送っていない。承認は、変換が終わって押し直してから行う。
      if (flushRelationDrafts() === "composing") return false;
      // 名前の直しの待ち。後から押した判断で取り消されたら、待たずに抜ける（送らない）。
      const settlement = await Promise.race([
        settleRelationEdits(),
        token.cancelledSignal.then(() => "cancelled" as const),
      ]);
      // 後から押した判断が勝つ。送っていない承認は送らず、知らせもしない（印も残さない）。
      if (token.cancelled) return true;
      // 待つ間に確認の画面（run）が変わった・作品を切り替えた・作業場（path と開き直しの番号）が替わった時は、承認しない（知らせもしない）。
      // 画面を閉じた・関係の画面から外れた（別のタブへ切り替えた）だけでは、押した承認は送り切る
      // （基点は押した時点で送るので、その時も承認は残っていた）。
      if (
        useCodexStructureExtractionStore.getState().projection?.runId !==
          reviewRunId ||
        getCurrentProjectId() !== reviewProjectId ||
        !isSameWorkspaceIdentity(reviewWorkspace)
      ) {
        return false;
      }
      // 待つ間の名前の保存で登録済みになった関係は、承認の必要がない。承認も知らせもしない。
      if (isRelationSettled(proposalId, proposals)) return true;
      if (settlement !== "saved") {
        // 保存の失敗の知らせは送った時に出ている。上限を超えた時は、ここで知らせる。
        if (settlement === "timeout") {
          toast.error(t("codex.structureReview.relationReview.saveFailed"));
        }
        return false;
      }
      return await sendRelationDecision(proposalId, "approved", token);
    } catch (error) {
      reportSaveFailure(error);
      return false;
    } finally {
      updateApproving(
        new Set([...approvingRef.current].filter((id) => id !== proposalId)),
      );
    }
  };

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

  const handleSelect = (proposalId: string) => {
    if (onSelectProposal) onSelectProposal(proposalId);
    else if (boundToStore) selectRelationProposal(proposalId);
  };

  return (
    <div
      className="grid min-h-[220px] grid-cols-1 gap-2 overflow-hidden rounded border border-border md:grid-cols-[minmax(180px,38%)_1fr]"
      data-testid="codex-relation-proposal-review"
    >
      <div className="flex max-h-80 flex-col border-b border-border md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-2 border-b border-border px-2 py-1.5">
          <span className="text-xs font-medium text-foreground">
            {t("codex.structureReview.relationReview.title")}
          </span>
          <span
            className="text-[10px] text-muted-foreground"
            data-testid="codex-relation-bulk-approve-disabled"
            title={t("codex.structureReview.relationReview.bulkApproveTitle")}
          >
            {t("codex.structureReview.relationReview.noBulkApprove")}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {proposals.length === 0 ? (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              {t("codex.structureReview.relationReview.noRelations")}
            </p>
          ) : (
            proposals.map((proposal) => (
              <CodexRelationProposalCard
                key={proposal.proposalId}
                proposal={proposal}
                selected={proposal.proposalId === selectedProposalId}
                onSelect={() => handleSelect(proposal.proposalId)}
                applying={applying}
                approving={approvingIds.has(proposal.proposalId)}
                onDecide={(status) => {
                  if (!boundToStore) return;
                  // 判断は押した時点から、適用が待つ（承認は直しの待ちの後に送られ、その間も適用は待つ）。
                  if (status === "approved") {
                    void trackDecisionForApply(
                      approveRelation(proposal.proposalId),
                    );
                    return;
                  }
                  void trackDecisionForApply(
                    sendRelationDecision(
                      proposal.proposalId,
                      status,
                      beginRelationDecision(proposal.proposalId),
                    ),
                  );
                }}
              />
            ))
          )}
        </div>
      </div>

      <div className="flex max-h-80 min-w-0 flex-col gap-3 overflow-y-auto px-3 py-2">
        <span className="text-xs font-medium text-foreground">
          {t("codex.structureReview.relationReview.details")}
        </span>
        {!selected ? (
          <p className="text-xs text-muted-foreground">
            {t("codex.structureReview.relationReview.selectProposal")}
          </p>
        ) : (
          <>
            {boundToStore &&
            !selected.application &&
            selected.applicability !== "already-satisfied" ? (
              <CodexRelationEditor
                key={selected.proposalId}
                proposal={selected}
                onChange={(patch) =>
                  sendRelationPatch(selected.proposalId, patch)
                }
                onSwapEndpoints={() => void sendSwap(selected.proposalId)}
                disabled={applying}
              />
            ) : (
              <CodexRelationReading
                from={selected.subjectLabel}
                to={selected.objectLabel}
                label={selected.proposal.payload.relation.forwardLabel}
              />
            )}
            {selected.application && (
              <p
                className="text-[10px] text-muted-foreground"
                data-testid="codex-relation-applied-readonly"
              >
                {t("codex.structureReview.relationReview.appliedReadonly")}
              </p>
            )}
            {!selected.application &&
              selected.applicability === "already-satisfied" && (
                <p
                  className="text-[10px] text-muted-foreground"
                  data-testid="codex-relation-already-satisfied-readonly"
                >
                  {t(
                    "codex.structureReview.relationReview.alreadySatisfiedReadonly",
                  )}
                </p>
              )}
            <CodexExtractionEvidencePane
              proposal={{
                evidence: selected.evidence,
                blockedReason: selected.blockedReason,
              }}
              hideBindingSummary
              onEvidenceClick={onEvidenceClick}
            />
          </>
        )}
      </div>
    </div>
  );
}
