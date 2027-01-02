import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { defaultEditorNavigationPorts } from "@/features/editor/editorNavigationPorts";
import { runAuthoritativeMutation } from "@/features/concurrency/mutationAuthority";
import { buildUnreadableProposalRows } from "@/application/narrative-extraction/d4UnreadableProposalRows";
import {
  narrativeExtractionDiscardUnreadableD4Proposal,
  type DiscardUnreadableD4ProposalResult,
} from "@/application/narrative-extraction/nativeApi";
import type { Review, Session } from "./PlotReviewSession";
import { SavedPlotCard } from "./SavedPlotCard";

interface Props {
  session: Session;
  review: Review;
  close: () => void;
  notes?: ReadonlyMap<string, string>;
}

export function SavedPlotReview({ session, review, close, notes }: Props) {
  const { t, i18n } = useTranslation();
  const [unreadable, setUnreadable] = useState<
    readonly DiscardUnreadableD4ProposalResult[]
  >(review.unreadable);
  const [confirm, setConfirm] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const { rows } = buildUnreadableProposalRows(
    unreadable,
    i18n.language.startsWith("ja") ? "ja" : "en",
  );
  function openScene(documentId: string) {
    if (!session.current()) return;
    openEditorDocument(
      {
        target: { kind: "scene", documentId },
        mode: "pinned",
        revealEditor: true,
        focusEditor: false,
        syncSceneContext: true,
      },
      defaultEditorNavigationPorts,
    );
    close();
  }

  async function discard(proposalId: string) {
    if (pending.current || !session.current()) return;
    if (confirm !== proposalId) {
      setConfirm(proposalId);
      return;
    }
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const result = await runAuthoritativeMutation(session.authority, () =>
        narrativeExtractionDiscardUnreadableD4Proposal(
          session.projectId,
          proposalId,
        ),
      );
      if (
        result.status !== "current" ||
        result.value.proposalId !== proposalId
      ) {
        setFailed(true);
        return;
      }
      setUnreadable((items) =>
        items.filter((item) => item.proposalId !== proposalId),
      );
      if (!review.proposals.length && unreadable.length === 1) close();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setBusy(false);
      setConfirm(undefined);
    }
  }

  return (
    <>
      {review.proposals.length >= 20 && (
        <p role="status">{t("plotThread.reviewExtract.status.limit")}</p>
      )}
      {review.proposals.map((proposal, index) => (
        <SavedPlotCard
          key={proposal.currentRevisionId}
          session={session}
          runId={review.runId}
          proposalSetId={review.proposalSet.proposalSetId}
          proposal={proposal}
          index={index}
          openScene={openScene}
          note={notes?.get(proposal.currentRevisionId)}
        />
      ))}
      {rows.map(({ proposalId, reason, discardLabel, discardConfirmation }) => (
        <div key={proposalId} className="space-y-2 rounded border p-3">
          <p>{reason}</p>
          {confirm === proposalId && <p>{discardConfirmation}</p>}
          <button
            type="button"
            className="rounded border px-3 py-1"
            disabled={busy}
            onClick={() => void discard(proposalId)}
          >
            {discardLabel}
          </button>
          {confirm === proposalId && (
            <button
              type="button"
              className="px-3 py-1"
              disabled={busy}
              onClick={() => setConfirm(undefined)}
            >
              {t("plotThread.reviewExtract.cancel")}
            </button>
          )}
        </div>
      ))}
      {failed && <p role="alert">{t("common.error")}</p>}
    </>
  );
}
